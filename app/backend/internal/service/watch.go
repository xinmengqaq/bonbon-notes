package service

import (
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
	if s.catalogMode {
		n = n.IndexEntry()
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
	// Compact the index only after constructing full event payloads.
	if s.catalogMode {
		for _, r := range read {
			p := r.change.Path
			if n, ok := newSeen[p]; ok {
				newSeen[p] = n.IndexEntry()
			}
		}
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
