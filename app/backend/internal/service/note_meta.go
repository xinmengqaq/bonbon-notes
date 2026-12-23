package service

import (
	"errors"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"

	"go.uber.org/zap"

	"tangzhi/internal/atomic"
	"tangzhi/internal/library"
	"tangzhi/internal/logx"
	"tangzhi/internal/media"
	"tangzhi/internal/note"
	"tangzhi/internal/tags"
	"tangzhi/internal/txn"
)

// MetaInput 是 UpdateMeta / Create 的入参；字段为 nil 表示这次不改它，Tags 传空数组表示清空，
// Cover 传 {data:""} 表示去掉封面；Body 只在 Create 时用于一次写入正文。
// UpdateMeta 要求 Path/BaseMTime/Gen 目标证据且拒绝 Body；Create 只要求 Gen。
type MetaInput struct {
	ID        string      `json:"id"`
	Title     *string     `json:"title,omitempty"`
	Tags      *[]string   `json:"tags,omitempty"`
	Cover     *CoverInput `json:"cover,omitempty"`
	Body      *string     `json:"body,omitempty"`
	Path      string      `json:"path"`
	BaseMTime int64       `json:"baseMtime"`
	Gen       uint64      `json:"gen"`
}

// NoteRefInput 是 Duplicate / Delete 的入参：同一 id 有多份时必须靠 Path 选中那一份。
type NoteRefInput struct {
	ID        string `json:"id"`
	Path      string `json:"path"`
	BaseMTime int64  `json:"baseMtime"`
	Gen       uint64 `json:"gen"`
}

func (s *Service) updateMeta(in MetaInput) (any, error) {
	if in.Body != nil {
		return nil, errMetaBodyRejected
	}
	tok := s.captureRoot()
	syncPoint("UpdateMeta:captured")
	s.saveMu.Lock()
	defer s.saveMu.Unlock()
	if err := requireBaseMTime(in.BaseMTime); err != nil {
		return nil, err
	}
	root, rel, err := s.resolveNoteTarget(tok, in.Gen, in.ID, in.Path)
	if err != nil {
		return nil, err
	}
	loaded, err := loadNote(root, rel, in.ID)
	if err != nil {
		return nil, err
	}
	if loaded.info.ModTime().UnixMilli() != in.BaseMTime {
		return nil, errExternallyChanged
	}

	wantStem, titleChanged := "", false
	if in.Title != nil {
		stem, err := note.CleanTitle(*in.Title)
		if err != nil {
			return nil, err
		}
		// 只差大小写也当没改：Windows 上那是同一个文件，改了只会让索引和磁盘打架。
		if !strings.EqualFold(stem, loaded.note.Title) {
			wantStem, titleChanged = stem, true
		}
	}
	var newTags []string
	tagsChanged := false
	if in.Tags != nil {
		cleaned, err := tags.Clean(*in.Tags)
		if err != nil {
			return nil, err
		}
		newTags = cleaned
		if !slices.Equal(loaded.note.Tags, cleaned) {
			tagsChanged = true
		}
	}

	var coverPut *media.File
	coverRemoveRel := ""
	coverChanged := false
	if in.Cover != nil {
		if in.Cover.Data == "" {
			if loaded.note.Cover != "" {
				// 同 id 的另一份文件仍引用这张封面时只清当前笔记的引用，最后一份引用消失才回收封面。
				if media.OwnsCover(in.ID, loaded.note.Cover) && !s.coverReferencedElsewhere(root, rel, loaded.note.Cover) {
					coverRemoveRel = loaded.note.Cover
				}
				coverChanged = true
			}
		} else {
			data, err := decodeImage(in.Cover.Data)
			if err != nil {
				return nil, err
			}
			f, err := media.Prepare(media.Cover, in.ID, data, s.now())
			if err != nil {
				return nil, err
			}
			coverPut = &f
			// 同一个路径只 Put 覆盖；路径变了且旧封面没有其它引用才把旧图 Remove。
			if media.OwnsCover(in.ID, loaded.note.Cover) && loaded.note.Cover != f.Rel &&
				!s.coverReferencedElsewhere(root, rel, loaded.note.Cover) {
				coverRemoveRel = loaded.note.Cover
			}
			coverChanged = true
		}
	}

	var coverSnap *fileSnapshot
	if coverRemoveRel != "" {
		oldRel := strings.ReplaceAll(coverRemoveRel, `\`, "/")
		oldFull := filepath.Join(root, filepath.FromSlash(oldRel))
		snap, err := snapshotFile(oldFull)
		switch {
		case err == nil:
			coverSnap = &snap
		case errors.Is(err, fs.ErrNotExist):
			coverRemoveRel = ""
		case errors.Is(err, errExternallyChanged):
			return nil, err
		default:
			return nil, readError(err)
		}
	}

	if !titleChanged && !tagsChanged && !coverChanged {
		return loaded.note, nil // 没有实际变化：不写盘，也不动 updated
	}

	if !titleChanged && !coverChanged {
		return s.saveTagsOnly(root, rel, in.ID, loaded, newTags)
	}

	// 改名与换封面进事务；撞上外部同名文件时按同一套规则重选名字再试。
	var lastErr error
	for attempt := 0; attempt < 5; attempt++ {
		if attempt > 0 {
			// 重试前重新核验源版本仍是读到的那份；不存在/读不了分别保留 1001/2003，只有版本或内容变了才算 2004。
			cur, err := loadNote(root, rel, in.ID)
			if err != nil {
				return nil, err
			}
			if !os.SameFile(loaded.info, cur.info) || !sameFileVersion(loaded.info, cur.info) || cur.sum != loaded.sum || !sameNoteContent(cur.note, loaded.note) {
				return nil, errExternallyChanged
			}
			if coverPut != nil {
				fresh := media.Reroll(media.Cover, in.ID, *coverPut)
				coverPut = &fresh
			}
		}
		newRel, renamed := rel, false
		if titleChanged {
			occupied, err := library.TakenIn(root, path.Dir(rel))
			if err != nil {
				return nil, readError(err)
			}
			taken := func(candidate string) bool {
				return !strings.EqualFold(candidate, rel) && occupied(candidate)
			}
			// 同名路径不能进事务：Put 和 Remove 会作用在同一个文件上，先把文件移走再删掉。
			if candidate := note.FileRel(rel, wantStem, taken); candidate != rel {
				newRel, renamed = candidate, true
			}
		}

		n := loaded.note
		if tagsChanged {
			n.Tags = newTags
		}
		if coverChanged {
			if in.Cover.Data == "" {
				n.Cover = ""
			} else {
				n.Cover = coverPut.Rel
			}
		}
		n.Updated = s.now()
		out, err := note.Render(n)
		if err != nil {
			return nil, err
		}
		full := filepath.Join(root, filepath.FromSlash(rel))
		syncPoint("updateMeta:before-commit")
		// 事务前最后核对同一身份、版本与内容摘要；替换/移除仍带原内容摘要前提。
		if err := checkLoaded(full, loaded); err != nil {
			return nil, err
		}
		var oldCoverRel string
		if coverSnap != nil {
			oldCoverRel = strings.ReplaceAll(coverRemoveRel, `\`, "/")
			oldFull := filepath.Join(root, filepath.FromSlash(oldCoverRel))
			missing, err := checkCoverSnapshot(oldFull, *coverSnap)
			switch {
			case missing:
				// 旧封面在提交前消失：跳过旧封面的 Remove，正文仍按本次请求更新引用。
				coverSnap = nil
				coverRemoveRel = ""
			case err != nil:
				return nil, err
			}
		}

		tx := txn.Begin(root)
		if coverPut != nil {
			if err := os.MkdirAll(filepath.Join(root, filepath.FromSlash(path.Dir(coverPut.Rel))), 0o755); err != nil {
				return nil, writeError(err)
			}
			tx.PutNew(coverPut.Rel, coverPut.Data)
		}
		if coverSnap != nil {
			tx.Remove(oldCoverRel, coverSnap.sum)
		}
		if renamed {
			tx.PutNew(newRel, out)
			tx.Remove(rel, txn.Sum(loaded.data))
		} else {
			tx.Replace(rel, out, txn.Sum(loaded.data))
		}
		superseded, mtimes, err := tx.Commit()
		if err != nil {
			if errors.Is(err, fs.ErrExist) && !errors.Is(err, txn.ErrRollbackFailed) {
				lastErr = err
				continue
			}
			return nil, err
		}
		dropSuperseded(superseded)
		if renamed {
			s.replacePath(root, in.ID, rel, newRel)
			s.forgetOwn(root, rel)
		}
		n.Title, n.Path = note.Title(newRel), newRel
		if renamed {
			n.MTime = mtimes[newRel]
		} else {
			n.MTime = mtimes[rel]
		}
		s.rememberOwn(root, newRel, n, len(out))
		logx.For(logx.Store).Debug("UpdatedMeta", zap.String("id", n.ID), zap.String("path", newRel), zap.Int("size", len(out)))
		return n, nil
	}
	if lastErr != nil {
		return nil, lastErr
	}
	return nil, errNameTaken
}

func (s *Service) saveTagsOnly(root, rel, id string, loaded loadedNote, newTags []string) (any, error) {
	n := loaded.note
	n.Tags = newTags
	n.Updated = s.now()
	out, err := note.Render(n)
	if err != nil {
		return nil, err
	}
	full := filepath.Join(root, filepath.FromSlash(rel))
	mtime, err := atomic.WriteIf(full, out, func() error {
		return checkLoaded(full, loaded)
	})
	if err != nil {
		return nil, err
	}
	n.MTime = mtime
	s.rememberOwn(root, rel, n, len(out))
	logx.For(logx.Store).Debug("UpdatedMeta", zap.String("id", id), zap.String("path", rel), zap.Int("size", len(out)))
	return n, nil
}

// replacePath 把 id 的索引从 oldRel 换成 newRel；同一 id 的其他路径保留。
// 整份 map 和新切片都重建，让并发读索引的请求看到的是完整的一份。根变了或索引已经被重扫过就不替换。
func (s *Service) replacePath(root, id, oldRel, newRel string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.root == nil || *s.root != root {
		return
	}
	current := s.paths[id]
	if !slices.Contains(current, oldRel) {
		return
	}
	next := make([]string, 0, len(current))
	for _, p := range current {
		if p == oldRel || p == newRel {
			continue
		}
		next = append(next, p)
	}
	next = append(next, newRel)
	paths := make(map[string][]string, len(s.paths))
	for k, v := range s.paths {
		paths[k] = v
	}
	paths[id] = next
	s.paths = paths
}
