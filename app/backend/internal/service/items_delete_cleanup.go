package service

import (
	"path/filepath"
	"slices"
	"strings"
)

func noteInsideFolders(notePath string, folders []folderDeleteTarget) bool {
	clean := cleanRelSlash(notePath)
	if clean == "" || !filepath.IsLocal(filepath.FromSlash(clean)) {
		return false
	}
	for i := range folders {
		if pathWithinFolder(clean, folders[i].rel) {
			return true
		}
	}
	return false
}

// cleanupDeletedFolder 在整个请求成功后清掉夹内笔记的索引、当前副本与监听基线。
// 调用方持 saveMu；路径包含关系按目录段判断，夹内所有扫描到的 .md 与索引中的路径都清掉。
func (s *Service) cleanupDeletedFolder(root, folderRel string, scannedNotes []string) {
	type indexedPath struct{ id, rel string }
	var indexed []indexedPath
	rels := make(map[string]bool)
	s.mu.Lock()
	if s.root != nil && *s.root == root {
		for id, paths := range s.paths {
			for _, rel := range paths {
				if pathWithinFolder(rel, folderRel) {
					indexed = append(indexed, indexedPath{id: id, rel: rel})
					rels[rel] = true
				}
			}
		}
		for rel := range s.seen {
			if pathWithinFolder(rel, folderRel) {
				rels[rel] = true
			}
		}
	}
	s.mu.Unlock()
	for _, rel := range scannedNotes {
		rels[rel] = true
	}
	for _, item := range indexed {
		s.dropPath(root, item.id, item.rel)
	}
	all := make([]string, 0, len(rels))
	for rel := range rels {
		all = append(all, rel)
	}
	slices.Sort(all)
	for _, rel := range all {
		s.forgetOwn(root, rel)
	}
}

// coverReferencedOutsideBatch 检查索引里是否有不在本次删除集合中的笔记仍引用 coverRel。
// 调用方持 saveMu；根对不上时按仍被引用处理，宁可留下封面也不误回收共享文件。
func (s *Service) coverReferencedOutsideBatch(root, coverRel string, deleting map[string]bool) bool {
	coverRel = strings.ReplaceAll(coverRel, `\`, "/")
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.root == nil || *s.root != root {
		return true
	}
	for p, n := range s.seen {
		if deleting[p] {
			continue
		}
		if strings.ReplaceAll(n.Cover, `\`, "/") == coverRel {
			return true
		}
	}
	return false
}
