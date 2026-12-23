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

// create 写 md；带封面时封面先 Put、md 后 Put，同一个事务。
func (s *Service) create(in MetaInput) (any, error) {
	tok := s.captureRoot()
	syncPoint("Create:captured")
	if in.Title == nil {
		return nil, note.ErrTitleEmpty
	}
	stem, err := note.CleanTitle(*in.Title)
	if err != nil {
		return nil, err
	}
	cleaned := []string{}
	if in.Tags != nil {
		cleaned, err = tags.Clean(*in.Tags)
		if err != nil {
			return nil, err
		}
	}
	coverSrc, err := coverBytes(in.Cover)
	if err != nil {
		return nil, err
	}
	body := ""
	if in.Body != nil {
		body = *in.Body
	}

	// 和保存排同一个队，再核对发起时的库根与请求代际：换库之后不能拿旧请求写新库。
	s.saveMu.Lock()
	defer s.saveMu.Unlock()
	root, err := s.currentRootForToken(tok)
	if errors.Is(err, errNoRoot) {
		return nil, library.ErrUnavailable
	}
	if err != nil {
		return nil, err
	}
	if in.Gen == 0 || in.Gen != tok.gen {
		return nil, errStaleRoot
	}
	id, err := s.freshID()
	if err != nil {
		return nil, err
	}
	at := s.now()
	n := note.Note{Meta: note.Meta{ID: id, Tags: cleaned, Created: at, Updated: at}, Body: body}
	var cover *media.File
	if coverSrc != nil {
		f, err := media.Prepare(media.Cover, id, coverSrc, at)
		if err != nil {
			return nil, err
		}
		cover = &f
	}
	// 新笔记直接落在库根，不再替用户建 notes/；已有子夹里的笔记照常读写。
	return s.writeNew(root, ".", stem, "Created", n, cover, nil)
}

// duplicate 复制正文、标签与封面副本，写新 md 和封面到同一个事务。
func (s *Service) duplicate(in NoteRefInput) (any, error) {
	tok := s.captureRoot()
	syncPoint("Duplicate:captured")
	s.saveMu.Lock()
	defer s.saveMu.Unlock()
	root, rel, err := s.resolveNoteTarget(tok, in.Gen, in.ID, in.Path)
	if errors.Is(err, errNoRoot) {
		return nil, library.ErrUnavailable
	}
	if err != nil {
		return nil, err
	}
	if err := requireBaseMTime(in.BaseMTime); err != nil {
		return nil, err
	}
	id := in.ID
	loaded, err := loadNote(root, rel, id)
	if err != nil {
		return nil, err
	}
	if loaded.info.ModTime().UnixMilli() != in.BaseMTime {
		return nil, errExternallyChanged
	}
	src := loaded.note
	newID, err := s.freshID()
	if err != nil {
		return nil, err
	}
	tagsCopy := slices.Clone(src.Tags)
	if tagsCopy == nil {
		tagsCopy = []string{}
	}
	at := s.now()
	n := note.Note{
		Meta: note.Meta{ID: newID, Tags: tagsCopy, Created: at, Updated: at},
		Body: src.Body,
	}
	// 副本必须有自己的封面文件：共用会在删副本时删到源笔记的封面上。
	var cover *media.File
	if src.Cover != "" {
		if f, ok := copyCover(root, newID, src.Cover); ok {
			cover = &f
			n.Cover = f.Rel
		}
	}
	onRetry := func() error {
		cur, err := loadNote(root, rel, id)
		if err != nil {
			return err
		}
		if !os.SameFile(loaded.info, cur.info) || !sameFileVersion(loaded.info, cur.info) || cur.sum != loaded.sum || !sameNoteContent(cur.note, src) {
			return errExternallyChanged
		}
		return nil
	}
	return s.writeNew(root, path.Dir(rel), src.Title, "Duplicated", n, cover, onRetry)
}

// copyCover 把源封面原样复制给新 id；读不到、格式不认都只是副本不带封面，
// 不能因为封面让复制失败。
func copyCover(root, newID, srcRel string) (media.File, bool) {
	rel := strings.ReplaceAll(srcRel, `\`, "/")
	log := logx.For(logx.Store)
	if !filepath.IsLocal(filepath.FromSlash(rel)) {
		log.Debug("CopyCover", zap.String("path", rel))
		return media.File{}, false
	}
	full := filepath.Join(root, filepath.FromSlash(rel))
	snap, err := snapshotFile(full)
	if err != nil {
		log.Warn("CopyCover", zap.String("path", rel), logx.SysCode(err))
		return media.File{}, false
	}
	return media.CoverFromBytes(newID, snap.data)
}

// freshID 在索引里重抽，避免新建或复制出来的 id 撞上现有笔记。
func (s *Service) freshID() (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for range 5 {
		id := note.NewID()
		if len(s.paths[id]) == 0 {
			return id, nil
		}
	}
	return "", errIDExhausted
}

// writeNew 在 root 的 dir 里按重名规则给 stem 挑名字，写一份新 md 并加进索引；dir 为 "." 表示库根。
// 有封面时封面先 Put、md 后 Put，同一个事务；没有封面时用无覆盖新建，名字被外部占了就重选。
// 名字只负责加 (2)：调用方给的 stem 必须已经是合法的文件名。
func (s *Service) writeNew(root, dir, stem, op string, n note.Note, cover *media.File, onRetry func() error) (note.Note, error) {
	var cov *media.File
	if cover != nil {
		c := *cover
		cov = &c
	}
	var lastErr error
	for attempt := 0; attempt < 5; attempt++ {
		if attempt > 0 && onRetry != nil {
			if err := onRetry(); err != nil {
				return note.Note{}, err
			}
		}
		if attempt > 0 && cov != nil {
			fresh := media.Reroll(media.Cover, n.ID, *cov)
			cov = &fresh
		}
		// 每轮重读目录项：别人在这期间占掉的候选名字要能看见。
		occupied, err := library.TakenIn(root, dir)
		if err != nil {
			return note.Note{}, readError(err)
		}
		rel := note.FileRel(path.Join(dir, stem+".md"), stem, occupied)
		if cov != nil {
			n.Cover = cov.Rel
		} else {
			n.Cover = ""
		}
		out, err := note.Render(n)
		if err != nil {
			return note.Note{}, err
		}
		syncPoint("writeNew:before-place:" + op)
		full := filepath.Join(root, filepath.FromSlash(rel))
		var mtime int64
		if cov == nil {
			mtime, err = atomic.WriteNew(full, out)
			if err != nil {
				if errors.Is(err, fs.ErrExist) {
					lastErr = err
					continue
				}
				return note.Note{}, err
			}
		} else {
			if err := os.MkdirAll(filepath.Join(root, filepath.FromSlash(path.Dir(cov.Rel))), 0o755); err != nil {
				return note.Note{}, writeError(err)
			}
			tx := txn.Begin(root)
			tx.PutNew(cov.Rel, cov.Data)
			tx.PutNew(rel, out)
			superseded, mtimes, err := tx.Commit()
			if err != nil {
				if errors.Is(err, fs.ErrExist) && !errors.Is(err, txn.ErrRollbackFailed) {
					lastErr = err
					continue
				}
				return note.Note{}, err
			}
			dropSuperseded(superseded)
			mtime = mtimes[rel]
		}
		n.Title, n.Path, n.MTime = note.Title(rel), rel, mtime
		s.addPath(root, n.ID, rel)
		s.rememberOwn(root, rel, n, len(out))
		logx.For(logx.Store).Debug(op, zap.String("id", n.ID), zap.String("path", rel), zap.Int("size", len(out)))
		return n, nil
	}
	if lastErr != nil {
		return note.Note{}, lastErr
	}
	return note.Note{}, errNameTaken
}
