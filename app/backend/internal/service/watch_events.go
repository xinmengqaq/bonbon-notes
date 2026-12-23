package service

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"sort"

	"go.uber.org/zap"

	"tangzhi/internal/logx"
	"tangzhi/internal/note"
)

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
		a.SameBody(b) &&
		a.Cover == b.Cover &&
		slices.Equal(a.Tags, b.Tags)
}
