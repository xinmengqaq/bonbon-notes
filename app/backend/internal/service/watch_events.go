package service

import (
	"errors"
	"io/fs"
	"path/filepath"
	"slices"
	"sort"

	"go.uber.org/zap"

	"tangzhi/internal/logx"
	"tangzhi/internal/note"
)

// buildWatchEvents 按整轮旧/新路径集合求差：
// 同路径内容变了发 updated；新路径发 added；旧路径消失发 removed。外部改名即 removed + added。
func buildWatchEvents(gen uint64, oldSeen, newSeen map[string]note.Note) []WatchEvent {
	var removed, updated, added []WatchEvent
	for p, n := range newSeen {
		old, ok := oldSeen[p]
		switch {
		case !ok:
			added = append(added, WatchEvent{Kind: "added", Gen: gen, Note: &n, Path: p})
		case !sameNoteContent(old, n):
			updated = append(updated, WatchEvent{Kind: "updated", Gen: gen, Note: &n, Path: p})
		}
	}
	for p := range oldSeen {
		if _, ok := newSeen[p]; !ok {
			removed = append(removed, WatchEvent{Kind: "removed", Gen: gen, Path: p})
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

func sortEventsByPath(events []WatchEvent) {
	sort.Slice(events, func(i, j int) bool {
		return events[i].Path < events[j].Path
	})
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

// sameNoteContent 比对页面看得见的内容，忽略 mtime：
// 路径、标题、正文、封面、标签任一变化都要推送（外部改名、改标签/封面）。
func sameNoteContent(a, b note.Note) bool {
	return a.Path == b.Path &&
		a.Title == b.Title &&
		a.SameBody(b) &&
		a.Cover == b.Cover &&
		slices.Equal(a.Tags, b.Tags)
}
