package service

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"time"

	"github.com/egoist/mygo"
	"go.uber.org/zap"

	"tangzhi/internal/logx"
	"tangzhi/internal/media"
	"tangzhi/internal/note"
	"tangzhi/internal/watch"
)

// defaultWatchInterval 是轮询间隔：代价是每秒一次目录扫描与每个 md 一次 stat，不读正文。
const defaultWatchInterval = time.Second

// WatchEvent 是推给页面的外部改动；Kind 为 added / updated / removed。
// removed 只带 ID 与 Path；added / updated 带整篇 Note 与新 Path。
// PreviousPath 只在同一身份一对一改名时为旧路径；Gen 是生成这条变化时的库代际。
type WatchEvent struct {
	Kind         string     `json:"kind"`
	Gen          uint64     `json:"gen"`
	Note         *note.Note `json:"note,omitempty"`
	ID           string     `json:"id,omitempty"`
	Path         string     `json:"path,omitempty"`
	PreviousPath string     `json:"previousPath,omitempty"`
}

var watchEvent = mygo.NewEvent[WatchEvent]("watch:change")

func broadcastWatchEvent(ev WatchEvent) {
	if err := watchEvent.Broadcast(ev); err != nil {
		logx.For(logx.Store).Warn("EmitChange", logx.SysCode(err))
	}
}

// MediaEvent 是外部图片新增/替换/删除的轻量失效通知；Path 是库内相对路径，Gen 是所属库代际。
type MediaEvent struct {
	Path string `json:"path"`
	Gen  uint64 `json:"gen"`
}

var mediaEvent = mygo.NewEvent[MediaEvent]("media:change")

func broadcastMediaEvent(ev MediaEvent) {
	if err := mediaEvent.Broadcast(ev); err != nil {
		logx.For(logx.Store).Warn("EmitMedia", logx.SysCode(err))
	}
}

type mediaSeenEntry struct {
	exists bool
	mtime  int64
	size   int64
}

// Stop 停掉外部改动轮询；写成函数而不是方法，因为导出方法都会被 mygo 绑给页面。
func Stop(s *Service) {
	s.mu.Lock()
	stop := s.watchStop
	s.watchStop = nil
	s.mu.Unlock()
	s.mediaMu.Lock()
	s.mediaRoot = ""
	s.mediaSeen = nil
	s.mediaMu.Unlock()
	if stop != nil {
		close(stop)
	}
	s.watchWG.Wait()
}

func (s *Service) startWatch() {
	interval := s.watchInterval
	if interval <= 0 {
		interval = defaultWatchInterval
	}
	s.mu.Lock()
	if s.watchStop != nil {
		s.mu.Unlock()
		return
	}
	stop := make(chan struct{})
	s.watchStop = stop
	s.watchWG.Add(1)
	s.mu.Unlock()

	go func() {
		defer s.watchWG.Done()
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		for {
			select {
			case <-stop:
				return
			case <-ticker.C:
				s.pollWatch()
			}
		}
	}()
}

// pollWatch 扫一次库，把外部变化同步进索引并按需广播。
// 拿 saveMu 和写操作排队：扫描期间不会夹进我们自己的写，自己的写才能按戳可靠忽略。
// 在持锁期间取当前根与代际并生成本轮事件，解锁后再广播，不能持锁等页面回调。
func (s *Service) pollWatch() {
	s.saveMu.Lock()
	s.mu.Lock()
	root := s.root
	gen := s.rootGen
	s.mu.Unlock()
	if root == nil {
		s.saveMu.Unlock()
		return
	}
	rootPath := *root
	changes, err := s.watcher.Poll(rootPath)
	if err != nil {
		s.saveMu.Unlock()
		// 库根被拔掉或暂时读不了时该错误每秒都会回来：只在进入失败时记一次，恢复后再失败再记。
		s.mu.Lock()
		wasDown := s.watchDown
		s.watchDown = true
		s.mu.Unlock()
		if !wasDown {
			logx.For(logx.Store).Warn("WatchScan", logx.SysCode(err))
		}
		return
	}
	s.mu.Lock()
	if s.root == nil || *s.root != rootPath || s.rootGen != gen {
		// 扫描期间根/代际已变，这份结果不属于当前会话。
		s.mu.Unlock()
		s.saveMu.Unlock()
		return
	}
	s.watchDown = false
	s.mu.Unlock()
	var events []WatchEvent
	if len(changes) > 0 {
		events = s.applyChanges(rootPath, gen, changes)
	}
	s.saveMu.Unlock()
	// 候选检查不碰 md/索引，放到保存锁外；换根/旧代际由 mediaMu 下的根代际核对丢弃。
	mediaEvents := s.pollMediaChanges(rootPath, gen)

	for _, ev := range events {
		if s.emitChange != nil {
			s.emitChange(ev)
		}
	}
	for _, ev := range mediaEvents {
		if s.emitMedia != nil {
			s.emitMedia(ev)
		}
	}
}

// observeMedia 登记页面实际请求到的非内部图片路径（包括暂时不存在的路径）作候选。
// 只接受当前根/代际；已有基线的候选不覆写，交给轮询比较出外部出现、替换或删除。
func (s *Service) observeMedia(root string, gen uint64, rel string, exists bool, mtime, size int64) {
	s.mediaMu.Lock()
	defer s.mediaMu.Unlock()
	if root == "" || s.mediaRoot != root || s.mediaGen != gen {
		return
	}
	if s.mediaSeen == nil {
		s.mediaSeen = map[string]mediaSeenEntry{}
	}
	if _, ok := s.mediaSeen[rel]; ok {
		return
	}
	s.mediaSeen[rel] = mediaSeenEntry{exists: exists, mtime: mtime, size: size}
}

// pollMediaChanges 按当前库代际检查候选的 mtime + size（不读正文）；
// 外部出现、替换或删除时更新基线并返回失效路径，旧代际或换根后的结果丢弃。
func (s *Service) pollMediaChanges(root string, gen uint64) []MediaEvent {
	type candidate struct {
		rel  string
		base mediaSeenEntry
	}
	s.mediaMu.Lock()
	if s.mediaRoot != root || s.mediaGen != gen {
		s.mediaMu.Unlock()
		return nil
	}
	candidates := make([]candidate, 0, len(s.mediaSeen))
	for rel, base := range s.mediaSeen {
		candidates = append(candidates, candidate{rel: rel, base: base})
	}
	s.mediaMu.Unlock()
	if len(candidates) == 0 {
		return nil
	}
	sort.Slice(candidates, func(i, j int) bool { return candidates[i].rel < candidates[j].rel })
	events := make([]MediaEvent, 0)
	for _, c := range candidates {
		state, ok := media.Inspect(root, c.rel)
		if !ok {
			continue
		}
		next := mediaSeenEntry{exists: state.Exists, mtime: state.MTime, size: state.Size}
		if next == c.base {
			continue
		}
		s.mediaMu.Lock()
		if s.mediaRoot == root && s.mediaGen == gen {
			if cur, ok := s.mediaSeen[c.rel]; ok && cur == c.base {
				s.mediaSeen[c.rel] = next
				s.mediaMu.Unlock()
				events = append(events, MediaEvent{Path: c.rel, Gen: gen})
				continue
			}
		}
		s.mediaMu.Unlock()
	}
	return events
}

// rememberOwn 记下自己刚写成的 md：watch 按 mtime+size 忽略它，广播比对也有最新正文。
func (s *Service) rememberOwn(root, rel string, n note.Note, size int) {
	if s.watcher != nil {
		s.watcher.RecordWrite(rel, n.MTime, int64(size))
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.root == nil || *s.root != root {
		return
	}
	if s.seen == nil {
		s.seen = map[string]note.Note{}
	}
	s.seen[rel] = n
}

// forgetOwn 记下自己删掉或改名挪走的 md：下一次轮询不把删除报成外部改动。
func (s *Service) forgetOwn(root, rel string) {
	if s.watcher != nil {
		s.watcher.RecordRemove(rel)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.root == nil || *s.root != root {
		return
	}
	delete(s.seen, rel)
}

type externalRead struct {
	change watch.Change
	note   note.Note
	size   int
}

// applyChanges 先读成功所有能读的 upsert 再按整轮磁盘状态统一计算身份、路径与事件。
// 调用方持着 saveMu；读失败路径保留旧基线等下一轮重读，且本轮不处理任何删除，避免把改名源提前删掉。
func (s *Service) applyChanges(root string, gen uint64, changes []watch.Change) []WatchEvent {
	log := logx.For(logx.Store)
	removedSizes := map[string]int64{}
	upsertChanges := make([]watch.Change, 0, len(changes))
	for _, c := range changes {
		if c.Kind == watch.Removed {
			removedSizes[c.Path] = c.Size
			continue
		}
		upsertChanges = append(upsertChanges, c)
	}

	read := make([]externalRead, 0, len(upsertChanges))
	readPaths := make(map[string]bool, len(upsertChanges))
	readSizes := make(map[string]int, len(upsertChanges))
	upsertFailed := false
	for _, c := range upsertChanges {
		n, size, ok := readExternalNote(root, c.Path)
		if !ok {
			upsertFailed = true
			continue
		}
		// 单条按路径确认成功；同一批里已成功的其它变化不会被这一篇拖着重报。
		if s.watcher != nil {
			s.watcher.Confirm(root, c.Path)
		}
		read = append(read, externalRead{change: c, note: n, size: size})
		readPaths[c.Path] = true
		readSizes[c.Path] = size
	}

	// 有 upsert 读不了时整轮删除都留到下一轮：可能是导入改名的新目标暂时读不了。
	processRemovals := !upsertFailed
	if processRemovals {
		for _, c := range changes {
			if c.Kind == watch.Removed && s.watcher != nil {
				s.watcher.Confirm(root, c.Path)
			}
		}
	}

	var pruned []string
	s.mu.Lock()
	oldPaths := s.paths
	oldSeen := s.seen
	newPaths := make(map[string][]string, len(oldPaths)+len(read))
	for id, ps := range oldPaths {
		newPaths[id] = slices.Clone(ps)
	}
	newSeen := make(map[string]note.Note, len(oldSeen)+len(read))
	for p, n := range oldSeen {
		newSeen[p] = n
	}
	removePath := func(p string) {
		old, ok := newSeen[p]
		if !ok {
			return
		}
		delete(newSeen, p)
		kept := make([]string, 0, len(newPaths[old.ID]))
		for _, q := range newPaths[old.ID] {
			if q != p {
				kept = append(kept, q)
			}
		}
		if len(kept) == 0 {
			delete(newPaths, old.ID)
		} else {
			newPaths[old.ID] = kept
		}
	}
	if processRemovals {
		for p := range removedSizes {
			removePath(p)
		}
	}
	for _, r := range read {
		p, n := r.change.Path, r.note
		if old, ok := newSeen[p]; ok && old.ID != n.ID {
			removePath(p)
		}
		newSeen[p] = n
		if !slices.Contains(newPaths[n.ID], p) {
			next := make([]string, 0, len(newPaths[n.ID])+1)
			next = append(next, newPaths[n.ID]...)
			next = append(next, p)
			newPaths[n.ID] = next
		}
	}
	// 基线漏报删除时（例如改名源已不在磁盘）仍以磁盘为准清掉旧路径，事件按改名配对。
	if processRemovals {
		for _, r := range read {
			p, n := r.change.Path, r.note
			for _, oldPath := range oldPaths[n.ID] {
				if oldPath == p {
					continue
				}
				cur, ok := newSeen[oldPath]
				if !ok || cur.ID != n.ID {
					continue
				}
				if _, pending := removedSizes[oldPath]; pending {
					continue
				}
				if !diskAbsent(root, oldPath) {
					continue
				}
				removePath(oldPath)
				pruned = append(pruned, oldPath)
			}
		}
	}

	events := buildWatchEvents(gen, root, oldPaths, oldSeen, newPaths, newSeen, removedSizes, readPaths)
	for _, ev := range events {
		if ev.Kind == "removed" {
			log.Warn("ExternalChange", zap.String("id", ev.ID), zap.String("path", ev.Path), zap.Int64("size", removedSizes[ev.Path]))
			continue
		}
		log.Warn("ExternalChange", zap.String("id", ev.Note.ID), zap.String("path", ev.Note.Path), zap.Int("size", readSizes[ev.Note.Path]))
	}
	s.paths, s.seen = newPaths, newSeen
	s.mu.Unlock()
	if s.watcher != nil {
		for _, p := range pruned {
			s.watcher.Confirm(root, p)
		}
	}
	return events
}

// buildWatchEvents 按整轮旧/新路径集合计算事件：
// 同路径同 id 内容变了发 updated；占位不变的路径不报；
// 同一 id 一对一改名（旧路径最终消失、恰好一个新路径）合并成 updated + previousPath；
// 其余消失路径按路径 removed、新路径独立 added，哪怕同 id 还有别的路径保留。
func buildWatchEvents(gen uint64, root string, oldPaths map[string][]string, oldSeen map[string]note.Note, newPaths map[string][]string, newSeen map[string]note.Note, removedSizes map[string]int64, readPaths map[string]bool) []WatchEvent {
	var removed, updated, added []WatchEvent
	idSet := map[string]bool{}
	for id := range oldPaths {
		idSet[id] = true
	}
	for id := range newPaths {
		idSet[id] = true
	}
	ids := make([]string, 0, len(idSet))
	for id := range idSet {
		ids = append(ids, id)
	}
	sort.Strings(ids)

	for _, id := range ids {
		oldSet := sortedClone(oldPaths[id])
		actualNew := sortedClone(newPaths[id])
		effectiveNew := effectiveNewPaths(root, actualNew, oldSeen, readPaths, removedSizes)
		effectiveSet := make(map[string]bool, len(effectiveNew))
		for _, p := range effectiveNew {
			effectiveSet[p] = true
		}
		oldSetLookup := make(map[string]bool, len(oldSet))
		for _, p := range oldSet {
			oldSetLookup[p] = true
		}

		var oldOnly, newOnly []string
		for _, p := range oldSet {
			if !effectiveSet[p] {
				oldOnly = append(oldOnly, p)
				continue
			}
			oldN, okOld := oldSeen[p]
			newN, okNew := newSeen[p]
			if okOld && okNew && oldN.ID == id && newN.ID == id && !sameNoteContent(oldN, newN) {
				updated = append(updated, noteEvent("updated", gen, p, newN, ""))
			}
		}
		for _, p := range effectiveNew {
			if !oldSetLookup[p] {
				newOnly = append(newOnly, p)
			}
		}

		if len(oldSet) == 0 {
			for _, p := range effectiveNew {
				added = append(added, noteEvent("added", gen, p, newSeen[p], ""))
			}
			continue
		}
		if len(oldOnly) == 0 && len(newOnly) == 0 {
			continue
		}
		if len(newOnly) == 0 {
			for _, p := range oldOnly {
				if slices.Contains(actualNew, p) {
					continue // 删除推迟：源路径本轮仍保留在索引里
				}
				removed = append(removed, WatchEvent{Kind: "removed", Gen: gen, ID: id, Path: p})
			}
			continue
		}
		if len(oldOnly) == 0 {
			for _, p := range newOnly {
				added = append(added, noteEvent("added", gen, p, newSeen[p], ""))
			}
			continue
		}
		// 同路径互换 id（或循环轮换）：旧路径仍在，只是换了身份；按最终身份路径各发 updated。
		if oldPathsNowOwnedByOthers(oldOnly, id, newSeen) && newPathsWereOwnedByOthers(newOnly, id, oldSeen) {
			for _, p := range newOnly {
				updated = append(updated, noteEvent("updated", gen, p, newSeen[p], ""))
			}
			continue
		}
		// 同一 id 一对一改名：改名前后该 id 的有效路径集合都只含这一对，旧路径最终消失且无其它在册路径。
		if len(oldSet) == 1 && len(effectiveNew) == 1 && len(oldOnly) == 1 && len(newOnly) == 1 && pathGoneEvidence(root, oldOnly[0], newSeen, removedSizes) {
			updated = append(updated, noteEvent("updated", gen, newOnly[0], newSeen[newOnly[0]], oldOnly[0]))
			continue
		}
		for _, p := range oldOnly {
			if slices.Contains(actualNew, p) {
				continue
			}
			removed = append(removed, WatchEvent{Kind: "removed", Gen: gen, ID: id, Path: p})
		}
		for _, p := range newOnly {
			added = append(added, noteEvent("added", gen, p, newSeen[p], ""))
		}
	}
	sortEventsByPath(removed)
	sortEventsByPath(updated)
	sortEventsByPath(added)
	out := make([]WatchEvent, 0, len(removed)+len(updated)+len(added))
	out = append(out, removed...)
	out = append(out, updated...)
	out = append(out, added...)
	return out
}

// effectiveNewPaths 是分类事件时该 id 实际仍在的路径：
// 待删除或已从磁盘消失但本轮因删除推迟仍留在索引里的旧路径不参与改名配对。
func effectiveNewPaths(root string, actualNew []string, oldSeen map[string]note.Note, readPaths map[string]bool, removedSizes map[string]int64) []string {
	out := make([]string, 0, len(actualNew))
	for _, p := range actualNew {
		if _, pending := removedSizes[p]; pending {
			continue
		}
		if _, wasOld := oldSeen[p]; wasOld && !readPaths[p] && diskAbsent(root, p) {
			continue
		}
		out = append(out, p)
	}
	return out
}

func noteEvent(kind string, gen uint64, p string, n note.Note, previousPath string) WatchEvent {
	return WatchEvent{Kind: kind, Gen: gen, Note: &n, Path: p, PreviousPath: previousPath}
}

func diskAbsent(root, rel string) bool {
	_, err := os.Stat(filepath.Join(root, filepath.FromSlash(rel)))
	return errors.Is(err, fs.ErrNotExist)
}

// pathGoneEvidence 判断旧路径最终是否消失：索引里没有了、已确认待删除，或磁盘明确不存在。
// 权限或读取错误不算确定消失。
func pathGoneEvidence(root, rel string, newSeen map[string]note.Note, removedSizes map[string]int64) bool {
	if _, ok := newSeen[rel]; !ok {
		return true
	}
	if _, pending := removedSizes[rel]; pending {
		return true
	}
	return diskAbsent(root, rel)
}

func oldPathsNowOwnedByOthers(paths []string, id string, seen map[string]note.Note) bool {
	if len(paths) == 0 {
		return false
	}
	for _, p := range paths {
		n, ok := seen[p]
		if !ok || n.ID == id {
			return false
		}
	}
	return true
}

func newPathsWereOwnedByOthers(paths []string, id string, seen map[string]note.Note) bool {
	if len(paths) == 0 {
		return false
	}
	for _, p := range paths {
		n, ok := seen[p]
		if !ok || n.ID == id {
			return false
		}
	}
	return true
}

func sortEventsByPath(events []WatchEvent) {
	sort.Slice(events, func(i, j int) bool {
		if events[i].Path != events[j].Path {
			return events[i].Path < events[j].Path
		}
		if events[i].ID != events[j].ID {
			return events[i].ID < events[j].ID
		}
		if events[i].Note != nil && events[j].Note != nil {
			return events[i].Note.ID < events[j].Note.ID
		}
		return false
	})
}

func sortedClone(paths []string) []string {
	out := slices.Clone(paths)
	sort.Strings(out)
	return out
}

// readExternalNote 与 List 共用可信快照读取：身份、版本与正文来自同一份文件。
func readExternalNote(root, rel string) (note.Note, int, bool) {
	log := logx.For(logx.Store)
	full := filepath.Join(root, filepath.FromSlash(rel))
	snap, err := snapshotFile(full)
	if err != nil {
		if !errors.Is(err, fs.ErrNotExist) {
			log.Warn("ReadNote", zap.String("path", rel), logx.SysCode(err))
		}
		return note.Note{}, 0, false
	}
	return note.Parse(rel, snap.data, snap.info.ModTime()), len(snap.data), true
}

// sameNoteContent 比对页面看得见的内容，忽略 mtime 与 updated：
// ID、路径、标题、正文、封面、标签任一变化都要推送（外部改名、改标签/封面）。
func sameNoteContent(a, b note.Note) bool {
	return a.ID == b.ID &&
		a.Path == b.Path &&
		a.Title == b.Title &&
		a.Body == b.Body &&
		a.Cover == b.Cover &&
		slices.Equal(a.Tags, b.Tags)
}
