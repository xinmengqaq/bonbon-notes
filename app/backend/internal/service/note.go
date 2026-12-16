package service

import (
	"errors"
	"fmt"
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

var (
	errNoteNotFound      = errors.New("service: no note with this id")
	errAmbiguousID       = errors.New("service: more than one note has this id")
	errExternallyChanged = errors.New("service: the file changed since it was read")
	errReadNote          = errors.New("service: cannot read the note file")
	errStaleRoot         = errors.New("service: the request belongs to a library that is no longer active")
	errNoRoot            = errors.New("service: no library root is enabled")
	errWrite             = errors.New("service: cannot create the note directory or file")
)

// writeError 保留底层错误链，让 convert.go 仍能分出权限、磁盘满，再落到 WriteFailed。
func writeError(err error) error {
	return fmt.Errorf("%w: %w", errWrite, err)
}

// loadedNote 是读盘并核验过身份的一篇笔记；四个调用方共用这段读取规则。
type loadedNote struct {
	note note.Note
	data []byte
	info os.FileInfo
}

// loadNote 读文件 → 取文件信息 → 解析 → 核对 id；不存在 1001、读不了 2003、id 不符 2004。
func loadNote(root, rel, id string) (loadedNote, error) {
	full := filepath.Join(root, filepath.FromSlash(rel))
	data, err := readFileHook(full)
	if err != nil {
		return loadedNote{}, readError(err)
	}
	info, err := os.Stat(full)
	if err != nil {
		return loadedNote{}, readError(err)
	}
	n := note.Parse(rel, data, info.ModTime())
	if n.ID != id {
		// 索引说这个路径是这篇，文件里已经是另一个 id：文件被换过，不碰它。
		return loadedNote{}, errExternallyChanged
	}
	return loadedNote{note: n, data: data, info: info}, nil
}

// SaveInput 是 SaveBody 的入参；BaseMTime 是页面手里那版文件的 mtime（Unix 毫秒）。
type SaveInput struct {
	ID        string `json:"id"`
	Body      string `json:"body"`
	BaseMTime int64  `json:"baseMtime"`
}

func (s *Service) saveBody(in SaveInput) (any, error) {
	tok := s.captureRoot()
	syncPoint("SaveBody:captured")
	// 先拿写锁，再核对请求发起时所属的库根与路径；不能用锁前解析出的路径写盘。
	s.saveMu.Lock()
	defer s.saveMu.Unlock()
	root, rel, err := s.resolveNoteForToken(tok, in.ID)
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

	n := loaded.note
	n.Body = in.Body
	n.Updated = s.now().UTC()
	out, err := note.Render(n)
	if err != nil {
		return nil, err
	}
	full := filepath.Join(root, filepath.FromSlash(rel))
	// rename 前再 stat 一次，把「检查完到写完」之间落地的外部写入也拦住。
	mtime, err := atomic.WriteIf(full, out, func() error {
		after, err := os.Stat(full)
		if err != nil {
			return readError(err)
		}
		if after.ModTime().UnixMilli() != in.BaseMTime {
			return errExternallyChanged
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	n.MTime = mtime
	s.rememberOwn(root, rel, n, len(out))
	logx.For(logx.Store).Debug("Saved", zap.String("id", n.ID), zap.String("path", rel), zap.Int("size", len(out)))
	return n, nil
}

// readError 把「文件没了」和「读不了」分开：前者是 1001，后者是 2003。
func readError(err error) error {
	if errors.Is(err, fs.ErrNotExist) {
		return errNoteNotFound
	}
	return fmt.Errorf("%w: %w", errReadNote, err)
}

// MetaInput 是 UpdateMeta 的入参；字段为 nil 表示这次不改它，Tags 传空数组表示清空，
// Cover 传 {data:""} 表示去掉封面。
type MetaInput struct {
	ID    string      `json:"id"`
	Title *string     `json:"title,omitempty"`
	Tags  *[]string   `json:"tags,omitempty"`
	Cover *CoverInput `json:"cover,omitempty"`
}

func (s *Service) updateMeta(in MetaInput) (any, error) {
	tok := s.captureRoot()
	syncPoint("UpdateMeta:captured")
	s.saveMu.Lock()
	defer s.saveMu.Unlock()
	root, rel, err := s.resolveNoteForToken(tok, in.ID)
	if err != nil {
		return nil, err
	}
	loaded, err := loadNote(root, rel, in.ID)
	if err != nil {
		return nil, err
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
				if media.OwnsCover(in.ID, loaded.note.Cover) {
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
			// 同一个路径只 Put 覆盖；路径变了才把旧图 Remove。
			if media.OwnsCover(in.ID, loaded.note.Cover) && loaded.note.Cover != f.Rel {
				coverRemoveRel = loaded.note.Cover
			}
			coverChanged = true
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
			if cur.info.ModTime().UnixMilli() != loaded.info.ModTime().UnixMilli() || !sameNoteContent(cur.note, loaded.note) {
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
		n.Updated = s.now().UTC()
		out, err := note.Render(n)
		if err != nil {
			return nil, err
		}
		full := filepath.Join(root, filepath.FromSlash(rel))
		// 进事务之前最后再 stat 一次：检查完到提交之间落地的外部写入也拦住。
		after, err := os.Stat(full)
		if err != nil {
			return nil, readError(err)
		}
		if after.ModTime().UnixMilli() != loaded.info.ModTime().UnixMilli() {
			return nil, errExternallyChanged
		}

		tx := txn.Begin(root)
		if coverPut != nil {
			if err := os.MkdirAll(filepath.Join(root, filepath.FromSlash(path.Dir(coverPut.Rel))), 0o755); err != nil {
				return nil, writeError(err)
			}
			tx.PutNew(coverPut.Rel, coverPut.Data)
		}
		if coverRemoveRel != "" {
			oldRel := strings.ReplaceAll(coverRemoveRel, `\`, "/")
			oldFull := filepath.Join(root, filepath.FromSlash(oldRel))
			oldData, err := os.ReadFile(oldFull)
			if err == nil {
				tx.Remove(oldRel, txn.Sum(oldData))
			} else if !errors.Is(err, fs.ErrNotExist) {
				return nil, readError(err)
			}
		}
		if renamed {
			tx.PutNew(newRel, out)
			tx.Remove(rel, txn.Sum(loaded.data))
		} else {
			tx.Replace(rel, out, txn.Sum(loaded.data))
		}
		syncPoint("updateMeta:before-commit")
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
	n.Updated = s.now().UTC()
	out, err := note.Render(n)
	if err != nil {
		return nil, err
	}
	full := filepath.Join(root, filepath.FromSlash(rel))
	mtime, err := atomic.WriteIf(full, out, func() error {
		after, err := os.Stat(full)
		if err != nil {
			return readError(err)
		}
		if after.ModTime().UnixMilli() != loaded.info.ModTime().UnixMilli() {
			return errExternallyChanged
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	n.MTime = mtime
	s.rememberOwn(root, rel, n, len(out))
	logx.For(logx.Store).Debug("UpdatedMeta", zap.String("id", id), zap.String("path", rel), zap.Int("size", len(out)))
	return n, nil
}

// replacePath 把 id 的索引从 oldRel 换成 newRel；整份 map 和新切片都重建，
// 让并发读索引的请求看到的是完整的一份。根变了或索引已经被重扫过就不替换。
func (s *Service) replacePath(root, id, oldRel, newRel string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.root == nil || *s.root != root {
		return
	}
	if current := s.paths[id]; len(current) != 1 || current[0] != oldRel {
		return
	}
	paths := make(map[string][]string, len(s.paths))
	for k, v := range s.paths {
		paths[k] = v
	}
	paths[id] = []string{newRel}
	s.paths = paths
}
