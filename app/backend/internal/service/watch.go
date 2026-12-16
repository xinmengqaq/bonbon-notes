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
	"tangzhi/internal/note"
	"tangzhi/internal/watch"
)

// defaultWatchInterval 是轮询间隔：代价是每秒一次目录扫描与每个 md 一次 stat，不读正文。
const defaultWatchInterval = time.Second

// WatchEvent 是推给页面的外部改动；Kind 为 added / updated / removed。
// removed 只带 ID 与 Path；added / updated 带整篇 Note。
type WatchEvent struct {
	Kind string     `json:"kind"`
	Note *note.Note `json:"note,omitempty"`
	ID   string     `json:"id,omitempty"`
	Path string     `json:"path,omitempty"`
}

var watchEvent = mygo.NewEvent[WatchEvent]("watch:change")

func broadcastWatchEvent(ev WatchEvent) {
	if err := watchEvent.Broadcast(ev); err != nil {
		logx.For(logx.Store).Warn("EmitChange", logx.SysCode(err))
	}
}

// Stop 停掉外部改动轮询；写成函数而不是方法，因为导出方法都会被 mygo 绑给页面。
func Stop(s *Service) {
	s.mu.Lock()
	stop := s.watchStop
	s.watchStop = nil
	s.mu.Unlock()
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
func (s *Service) pollWatch() {
	s.saveMu.Lock()
	s.mu.Lock()
	root := s.root
	s.mu.Unlock()
	if root == nil {
		s.saveMu.Unlock()
		return
	}
	changes, err := s.watcher.Poll(*root)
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
	s.watchDown = false
	s.mu.Unlock()
	if len(changes) == 0 {
		s.saveMu.Unlock()
		return
	}
	events := s.applyChanges(*root, changes)
	s.saveMu.Unlock()

	for _, ev := range events {
		if s.emitChange != nil {
			s.emitChange(ev)
		}
	}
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
func (s *Service) applyChanges(root string, changes []watch.Change) []WatchEvent {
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

	events := buildWatchEvents(root, oldPaths, oldSeen, newPaths, newSeen, removedSizes)
	for _, ev := range events {
		if ev.Kind == "removed" {
			log.Warn("ExternalChange", zap.String("id", ev.ID), zap.String("path", ev.Path), zap.Int64("size", removedSizes[ev.Path]))
			continue
		}
		log.Warn("ExternalChange", zap.String("id", ev.Note.ID), zap.String("path", ev.Note.Path), zap.Int("size", noteSize(read, ev.Note.Path)))
	}
	s.paths, s.seen = newPaths, newSeen
	s.mu.Unlock()
	return events
}

// 同 ID 可能有多份文件。只有全部旧路径都离开原位，才把第一个新路径当作改名。
func buildWatchEvents(root string, oldPaths map[string][]string, oldSeen map[string]note.Note, newPaths map[string][]string, newSeen map[string]note.Note, removedSizes map[string]int64) []WatchEvent {
	var events, added []WatchEvent
	for _, id := range sortedIDs(oldPaths) {
		if len(newPaths[id]) > 0 {
			continue
		}
		for _, p := range sortedClone(oldPaths[id]) {
			events = append(events, WatchEvent{Kind: "removed", ID: id, Path: p})
		}
	}

	for _, id := range sortedIDs(newPaths) {
		firstNew := true
		for _, p := range sortedClone(newPaths[id]) {
			n := newSeen[p]
			if prev, ok := oldSeen[p]; ok && prev.ID == id {
				if !sameNoteContent(prev, n) {
					events = append(events, WatchEvent{Kind: "updated", Note: &n})
				}
				continue
			}
			if firstNew && identityMoved(root, id, oldPaths[id], newSeen, removedSizes) {
				events = append(events, WatchEvent{Kind: "updated", Note: &n})
			} else {
				added = append(added, WatchEvent{Kind: "added", Note: &n})
			}
			firstNew = false
		}
	}
	return append(events, added...)
}

func sortedIDs(paths map[string][]string) []string {
	ids := make([]string, 0, len(paths))
	for id := range paths {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	return ids
}

func sortedClone(paths []string) []string {
	out := slices.Clone(paths)
	sort.Strings(out)
	return out
}

// 删除可能因扫描不完整而推迟。只有明确不存在的路径才能当作已移走，权限错误不算。
func identityMoved(root, id string, oldPaths []string, newSeen map[string]note.Note, removedSizes map[string]int64) bool {
	for _, p := range oldPaths {
		if n, ok := newSeen[p]; !ok || n.ID != id {
			continue
		}
		if _, pending := removedSizes[p]; pending {
			continue
		}
		if _, err := os.Stat(filepath.Join(root, filepath.FromSlash(p))); !errors.Is(err, fs.ErrNotExist) {
			return false
		}
	}
	return len(oldPaths) > 0
}

func noteSize(read []externalRead, path string) int {
	for _, r := range read {
		if r.change.Path == path {
			return r.size
		}
	}
	return 0
}

// readExternalNote 和 List 一样先 stat 再读：拿到的 mtime 不会比正文新。
func readExternalNote(root, rel string) (note.Note, int, bool) {
	log := logx.For(logx.Store)
	full := filepath.Join(root, filepath.FromSlash(rel))
	info, err := os.Stat(full)
	if err != nil {
		if !errors.Is(err, fs.ErrNotExist) {
			log.Warn("ReadNote", zap.String("path", rel), logx.SysCode(err))
		}
		return note.Note{}, 0, false
	}
	if info.IsDir() {
		return note.Note{}, 0, false
	}
	data, err := readFileHook(full)
	if err != nil {
		log.Warn("ReadNote", zap.String("path", rel), logx.SysCode(err))
		return note.Note{}, 0, false
	}
	return note.Parse(rel, data, info.ModTime()), len(data), true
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
