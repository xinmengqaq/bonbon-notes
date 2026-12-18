package service

import (
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"reflect"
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
	errExternallyChanged = errors.New("service: the file changed since it was read")
	errReadNote          = errors.New("service: cannot read the note file")
	errStaleRoot         = errors.New("service: the request belongs to a library that is no longer active")
	errNoRoot            = errors.New("service: no library root is enabled")
	errWrite             = errors.New("service: cannot create the note directory or file")
	errMetaBodyRejected  = errors.New("service: UpdateMeta does not accept a body")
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
	sum  string
}

// fileSnapshot 是同一文件句柄读出的字节、身份/版本与内容摘要。
type fileSnapshot struct {
	data []byte
	info os.FileInfo
	sum  string
}

func sameFileVersion(a, b os.FileInfo) bool {
	return a.Size() == b.Size() && a.ModTime().Equal(b.ModTime())
}

// customReadFileHook 表示测试替换了 readFileHook；默认路径从固定句柄读，测试路径走 hook 以便注入失败或替换。
func customReadFileHook() bool {
	return reflect.ValueOf(readFileHook).Pointer() != reflect.ValueOf(os.ReadFile).Pointer()
}

// snapshotFile 固定打开一个文件句柄取身份、版本与内容摘要；读取结束后核对句柄和路径仍指向同一对象且版本、内容未变。
func snapshotFile(full string) (fileSnapshot, error) {
	f, err := os.Open(full)
	if err != nil {
		return fileSnapshot{}, err
	}
	defer f.Close()
	before, err := f.Stat()
	if err != nil {
		return fileSnapshot{}, err
	}
	if before.IsDir() {
		return fileSnapshot{}, &fs.PathError{Op: "read", Path: full, Err: errors.New("is a directory")}
	}
	var data []byte
	if customReadFileHook() {
		data, err = readFileHook(full)
	} else {
		data, err = io.ReadAll(f)
	}
	if err != nil {
		return fileSnapshot{}, err
	}
	after, err := f.Stat()
	if err != nil {
		return fileSnapshot{}, err
	}
	if !os.SameFile(before, after) || !sameFileVersion(before, after) {
		return fileSnapshot{}, errExternallyChanged
	}
	// 原地改写可能保留同一身份、大小与时间：再从同一句柄读一遍核对内容摘要。
	if _, err := f.Seek(0, io.SeekStart); err != nil {
		return fileSnapshot{}, err
	}
	again, err := io.ReadAll(f)
	if err != nil {
		return fileSnapshot{}, err
	}
	afterAgain, err := f.Stat()
	if err != nil {
		return fileSnapshot{}, err
	}
	if !os.SameFile(before, afterAgain) || !sameFileVersion(before, afterAgain) {
		return fileSnapshot{}, errExternallyChanged
	}
	sum := txn.Sum(data)
	if txn.Sum(again) != sum {
		return fileSnapshot{}, errExternallyChanged
	}
	pathInfo, err := os.Stat(full)
	if err != nil {
		return fileSnapshot{}, err
	}
	if !os.SameFile(before, pathInfo) || !sameFileVersion(before, pathInfo) {
		return fileSnapshot{}, errExternallyChanged
	}
	return fileSnapshot{data: data, info: before, sum: sum}, nil
}

// verifyPathContent 在写入前核对路径仍指向加载时的同一对象、版本与内容摘要。
func verifyPathContent(full string, expect os.FileInfo, wantSum string) error {
	f, err := os.Open(full)
	if err != nil {
		return err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return err
	}
	if info.IsDir() {
		return &fs.PathError{Op: "read", Path: full, Err: errors.New("is a directory")}
	}
	if !os.SameFile(expect, info) || !sameFileVersion(expect, info) {
		return errExternallyChanged
	}
	data, err := io.ReadAll(f)
	if err != nil {
		return err
	}
	after, err := f.Stat()
	if err != nil {
		return err
	}
	if !os.SameFile(expect, after) || !sameFileVersion(expect, after) {
		return errExternallyChanged
	}
	if txn.Sum(data) != wantSum {
		return errExternallyChanged
	}
	pathInfo, err := os.Stat(full)
	if err != nil {
		return err
	}
	if !os.SameFile(expect, pathInfo) || !sameFileVersion(expect, pathInfo) {
		return errExternallyChanged
	}
	return nil
}

func checkSnapshot(full string, snap fileSnapshot) error {
	return verifyPathContent(full, snap.info, snap.sum)
}

// checkCoverSnapshot 区分封面缺失、被替换与读取失败；缺失交给调用方决定是否跳过移除。
func checkCoverSnapshot(full string, snap fileSnapshot) (missing bool, err error) {
	err = checkSnapshot(full, snap)
	switch {
	case err == nil:
		return false, nil
	case errors.Is(err, fs.ErrNotExist):
		return true, nil
	case errors.Is(err, errExternallyChanged):
		return false, err
	default:
		return false, readError(err)
	}
}

// checkLoaded 核对当前磁盘文件仍是 loaded 读取到的那份；缺失仍是笔记不存在，读不了是读取失败。
func checkLoaded(full string, loaded loadedNote) error {
	err := checkSnapshot(full, fileSnapshot{data: loaded.data, info: loaded.info, sum: txn.Sum(loaded.data)})
	if errors.Is(err, errExternallyChanged) {
		return err
	}
	if err != nil {
		return readError(err)
	}
	return nil
}

// loadNote 读文件 → 解析 → 核对 id；不存在 1001、读不了 2003、身份/版本/内容或 id 不符 2004。
func loadNote(root, rel, id string) (loadedNote, error) {
	full := filepath.Join(root, filepath.FromSlash(rel))
	snap, err := snapshotFile(full)
	if err != nil {
		if errors.Is(err, errExternallyChanged) {
			return loadedNote{}, err
		}
		return loadedNote{}, readError(err)
	}
	n := note.Parse(rel, snap.data, snap.info.ModTime())
	if n.ID != id {
		// 索引说这个路径是这篇，文件里已经是另一个 id：文件被换过，不碰它。
		return loadedNote{}, errExternallyChanged
	}
	return loadedNote{note: n, data: snap.data, info: snap.info, sum: snap.sum}, nil
}

// SaveInput 是 SaveBody 的入参；Path/BaseMTime/Gen 是页面发起保存时手里那篇的目标证据。
type SaveInput struct {
	ID        string `json:"id"`
	Path      string `json:"path"`
	Body      string `json:"body"`
	BaseMTime int64  `json:"baseMtime"`
	Gen       uint64 `json:"gen"`
}

// requireBaseMTime 拒绝缺失或非法基线；0 不能当作“当前版本”。
func requireBaseMTime(base int64) error {
	if base <= 0 {
		return errNoteNotFound
	}
	return nil
}

func (s *Service) saveBody(in SaveInput) (any, error) {
	tok := s.captureRoot()
	syncPoint("SaveBody:captured")
	// 先拿写锁，再核对请求所属的库根、路径与目标版本；不能用锁前解析出的目标写盘。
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

	n := loaded.note
	n.Body = in.Body
	n.Updated = s.now().UTC()
	out, err := note.Render(n)
	if err != nil {
		return nil, err
	}
	full := filepath.Join(root, filepath.FromSlash(rel))
	// 落位前核对同一身份、版本与内容摘要，把检查到写完之间落地的外部写入也拦住。
	mtime, err := atomic.WriteIf(full, out, func() error {
		return checkLoaded(full, loaded)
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
		n.Updated = s.now().UTC()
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
	n.Updated = s.now().UTC()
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
