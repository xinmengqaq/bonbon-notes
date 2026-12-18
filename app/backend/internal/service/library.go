package service

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"

	"github.com/egoist/mygo"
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
	errNameTaken     = errors.New("service: the name picked for the new note is already on disk")
	errTrashFailed   = errors.New("service: cannot move the note to the trash")
	errRestoreFailed = errors.New("service: cannot put the cover back after a failed delete")
	errIDExhausted   = errors.New("service: cannot pick an unused note id")
)

// trashItem 测试替换它；正常构建就是系统回收站，删不了时文件留在原处。
var trashItem = mygo.Shell.TrashItemResult

// ListData 是 List() 的返回数据：所属库代际与整库笔记。
type ListData struct {
	Gen   uint64      `json:"gen"`
	Notes []note.Note `json:"notes"`
}

// list 跳过读不了的篇：一篇坏文件不该拖垮整个列表；暂时读不了的路径记下来让 watch 重试。
func (s *Service) list() (any, error) {
	// 和写操作、外部改动轮询排队：扫描出的索引与内容必须对得上当时的磁盘。
	s.saveMu.Lock()
	defer s.saveMu.Unlock()
	s.mu.Lock()
	root := s.root
	gen := s.rootGen
	s.mu.Unlock()
	if root == nil {
		return ListData{Gen: gen, Notes: []note.Note{}}, nil // 还没选库根不是失败
	}
	rels, err := library.Scan(*root)
	if err != nil {
		// 扫描不完整不能据此批量删除索引：保留上一份有效内容，等下一次重试。
		return nil, err
	}
	log := logx.For(logx.Store)
	s.mu.Lock()
	prevSeen := make(map[string]note.Note, len(s.seen))
	for p, n := range s.seen {
		prevSeen[p] = n
	}
	s.mu.Unlock()
	notes := make([]note.Note, 0, len(rels))
	paths := make(map[string][]string, len(rels))
	seen := make(map[string]note.Note, len(rels))
	var unreadable []string
	keepPrev := func(rel string) {
		if prev, ok := prevSeen[rel]; ok {
			notes = append(notes, prev)
			paths[prev.ID] = append(paths[prev.ID], rel)
			seen[rel] = prev
		}
	}
	for _, rel := range rels {
		full := filepath.Join(*root, filepath.FromSlash(rel))
		snap, err := snapshotFile(full)
		if err != nil {
			log.Warn("ReadNote", zap.String("path", rel), logx.SysCode(err))
			if !errors.Is(err, fs.ErrNotExist) {
				unreadable = append(unreadable, rel)
				keepPrev(rel)
			}
			continue
		}
		n := note.Parse(rel, snap.data, snap.info.ModTime())
		notes = append(notes, n)
		paths[n.ID] = append(paths[n.ID], rel)
		seen[rel] = n
	}
	s.setIndex(*root, gen, paths, seen)
	if len(unreadable) > 0 && s.watcher != nil {
		s.watcher.MarkRetry(*root, unreadable)
	}
	return ListData{Gen: gen, Notes: notes}, nil
}

// setIndex 只在根与代际没变时发布：扫描期间用户换了库，这份索引就不属于新根。
func (s *Service) setIndex(root string, gen uint64, paths map[string][]string, seen map[string]note.Note) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.root != nil && *s.root == root && s.rootGen == gen {
		s.paths, s.seen = paths, seen
	}
}

func (s *Service) setPaths(root string, gen uint64, paths map[string][]string) {
	s.setIndex(root, gen, paths, map[string]note.Note{})
}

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
	n := note.Note{Meta: note.Meta{ID: id, Tags: cleaned, Created: at.UTC(), Updated: at.UTC()}, Body: body}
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
	at := s.now().UTC()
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

// coverReferencedElsewhere 检查当前索引里除 ownerPath 外是否还有笔记引用 coverRel。
// 调用方持 saveMu；根对不上时按仍被引用处理，宁可留下封面也不误回收共享文件。
func (s *Service) coverReferencedElsewhere(root, ownerPath, coverRel string) bool {
	coverRel = strings.ReplaceAll(coverRel, `\`, "/")
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.root == nil || *s.root != root {
		return true
	}
	for p, n := range s.seen {
		if p == ownerPath {
			continue
		}
		if strings.ReplaceAll(n.Cover, `\`, "/") == coverRel {
			return true
		}
	}
	return false
}

func restoreCoverAfterAbort(id, coverRel, coverTrashed, coverFull string, cause error, log *zap.Logger) error {
	if rerr := atomic.PlaceNew(coverTrashed, coverFull); rerr != nil {
		log.Warn("DeletePartial", zap.String("id", id), zap.String("path", coverRel), logx.SysCode(rerr))
		return errors.Join(cause, fmt.Errorf("%w: cover kept at recoverable location: %w", errRestoreFailed, rerr))
	}
	return cause
}

func abortCoverTrash(id, coverRel, coverTrashed, coverFull string, verr error, log *zap.Logger) error {
	cause := fmt.Errorf("%w: trashed cover does not match verified target: %w", errExternallyChanged, verr)
	return restoreCoverAfterAbort(id, coverRel, coverTrashed, coverFull, cause, log)
}

func abortNoteTrash(id, rel, full, noteTrashed string, verr error, coverMoved bool, coverRel, coverTrashed, coverFull string, log *zap.Logger) error {
	base := fmt.Errorf("%w: trashed note does not match verified target: %w", errExternallyChanged, verr)
	restored := true
	errs := []error{base}
	if rerr := atomic.PlaceNew(noteTrashed, full); rerr != nil {
		restored = false
		log.Warn("DeletePartial", zap.String("id", id), zap.String("path", rel), logx.SysCode(rerr))
		errs = append(errs, fmt.Errorf("%w: note kept at recoverable location: %w", errRestoreFailed, rerr))
	}
	if coverMoved {
		if rerr := atomic.PlaceNew(coverTrashed, coverFull); rerr != nil {
			restored = false
			log.Warn("DeletePartial", zap.String("id", id), zap.String("path", coverRel), logx.SysCode(rerr))
			errs = append(errs, fmt.Errorf("%w: cover kept at recoverable location: %w", errRestoreFailed, rerr))
		}
	}
	if !restored {
		return errors.Join(errs...)
	}
	return base
}

// del 让 md 与自己的封面各进一次回收站；封面先走，md 失败时把封面无覆盖地挪回来。
// 外部路径的封面不碰：那不是应用写的。
func (s *Service) del(in NoteRefInput) (any, error) {
	tok := s.captureRoot()
	syncPoint("Delete:captured")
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
	n := loaded.note
	full := filepath.Join(root, filepath.FromSlash(rel))
	log := logx.For(logx.Store)
	var coverFull, coverRel, coverTrashed string
	var coverSnap *fileSnapshot
	coverMoved := false
	// 同 id 的另一份文件仍引用这张封面时只删当前笔记，最后一份引用消失才回收封面。
	if n.Cover != "" && media.OwnsCover(id, n.Cover) && !s.coverReferencedElsewhere(root, rel, n.Cover) {
		coverRel = strings.ReplaceAll(n.Cover, `\`, "/")
		if !filepath.IsLocal(filepath.FromSlash(coverRel)) {
			return nil, fmt.Errorf("%w: cover path is not inside the root", errTrashFailed)
		}
		coverFull = filepath.Join(root, filepath.FromSlash(coverRel))
		// 同名目录是用户的东西，不往回收站送；只处理文件。
		switch coverInfo, err := os.Lstat(coverFull); {
		case err == nil && !coverInfo.IsDir():
			snap, serr := snapshotFile(coverFull)
			if serr != nil {
				if errors.Is(serr, fs.ErrNotExist) {
					break
				}
				if errors.Is(serr, errExternallyChanged) {
					return nil, errExternallyChanged
				}
				return nil, readError(serr)
			}
			if err := checkLoaded(full, loaded); err != nil {
				return nil, err
			}
			missing, cerr := checkCoverSnapshot(coverFull, snap)
			if cerr != nil {
				return nil, cerr
			}
			if missing {
				break
			}
			coverSnap = &snap
		case err != nil && !errors.Is(err, fs.ErrNotExist):
			// 认不出封面在不在就先别删 md：md 删了封面还在，回滚不了。
			return nil, fmt.Errorf("%w: %w", errTrashFailed, err)
		}
	}
	if coverSnap != nil {
		// 最后核对后到回收之间的窗口由回收后的对象复核兜底；替换文件会被无覆盖放回原位。
		syncPoint("Delete:before-trash-cover")
		info, lerr := os.Lstat(coverFull)
		switch {
		case errors.Is(lerr, fs.ErrNotExist):
			log.Debug("CoverMissing", zap.String("id", id), zap.String("path", coverRel))
			coverSnap = nil
		case lerr != nil:
			return nil, readError(lerr)
		case info.IsDir():
			return nil, errExternallyChanged
		default:
			to, err := trashItem(coverFull)
			if err != nil {
				if _, lerr := os.Lstat(coverFull); errors.Is(lerr, fs.ErrNotExist) {
					log.Debug("CoverMissing", zap.String("id", id), zap.String("path", coverRel))
					coverSnap = nil
				} else {
					return nil, fmt.Errorf("%w: %w", errTrashFailed, err)
				}
				break
			}
			coverTrashed, coverMoved = to, true
			log.Debug("TrashedCover", zap.String("id", id), zap.String("path", coverRel))
			if verr := verifyPathContent(coverTrashed, coverSnap.info, coverSnap.sum); verr != nil {
				return nil, abortCoverTrash(id, coverRel, coverTrashed, coverFull, verr, log)
			}
		}
	}
	// 回收替身只能收到已核验的目标；封面处理后正文若被外部换过，不送错文件。
	if err := checkLoaded(full, loaded); err != nil {
		if coverMoved {
			return nil, restoreCoverAfterAbort(id, coverRel, coverTrashed, coverFull, err, log)
		}
		return nil, err
	}
	syncPoint("Delete:before-trash-note")
	noteTrashed, err := trashItem(full)
	if err != nil {
		cause := fmt.Errorf("%w: %w", errTrashFailed, err)
		if coverMoved {
			return nil, restoreCoverAfterAbort(id, coverRel, coverTrashed, coverFull, cause, log)
		}
		return nil, cause
	}
	if verr := verifyPathContent(noteTrashed, loaded.info, txn.Sum(loaded.data)); verr != nil {
		return nil, abortNoteTrash(id, rel, full, noteTrashed, verr, coverMoved, coverRel, coverTrashed, coverFull, log)
	}
	s.dropPath(root, id, rel)
	s.forgetOwn(root, rel)
	log.Debug("Deleted", zap.String("id", id), zap.String("path", rel), zap.Int("size", len(loaded.data)))
	return nil, nil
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

// dropSuperseded 删掉事务顶替下来的旧文件；删不掉只是留下垃圾，请求照样成功。
func dropSuperseded(superseded []string) {
	for _, old := range superseded {
		if err := os.Remove(old); err != nil {
			logx.For(logx.Store).Warn("DropSuperseded", zap.String("path", path.Join(txn.StagedDir, filepath.Base(old))), logx.SysCode(err))
		}
	}
}

// addPath 只在根没变时发布索引；整份 map 重建，让并发读索引的请求看到完整的一份。
func (s *Service) addPath(root, id, rel string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.root == nil || *s.root != root {
		return
	}
	if slices.Contains(s.paths[id], rel) {
		return
	}
	paths := make(map[string][]string, len(s.paths)+1)
	for k, v := range s.paths {
		paths[k] = v
	}
	paths[id] = append(slices.Clone(s.paths[id]), rel)
	s.paths = paths
}

// dropPath 只在索引仍指向这条路径时移除；同一 id 的其他路径保留。中间被 List 重扫过就 no-op，不动别人的索引。
func (s *Service) dropPath(root, id, rel string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.root == nil || *s.root != root {
		return
	}
	current := s.paths[id]
	if !slices.Contains(current, rel) {
		return
	}
	kept := make([]string, 0, len(current))
	for _, p := range current {
		if p != rel {
			kept = append(kept, p)
		}
	}
	paths := make(map[string][]string, len(s.paths))
	for k, v := range s.paths {
		if k != id {
			paths[k] = v
		}
	}
	if len(kept) > 0 {
		paths[id] = kept
	}
	s.paths = paths
}

// NoteMenuInput 是 OpenNoteMenu 的入参；X/Y 是页面坐标（CSS 像素），菜单开在右键处。
// Path/ID/Gen 是打开菜单时选中的目标证据，菜单期间换库或换身份不能让旧菜单落到同 ID 的另一份文件上。
type NoteMenuInput struct {
	ID   string `json:"id"`
	Path string `json:"path"`
	Gen  uint64 `json:"gen"`
	X    int    `json:"x"`
	Y    int    `json:"y"`
}

// showInFolder 测试替换它；正常构建打开系统文件管理器并选中文件。
var showInFolder = mygo.Shell.ShowItemInFolder

// openNoteMenu 弹出笔记的原生右键菜单，返回选中的动作；空串表示没选。
// 只在读一致路径快照时短暂持锁，不持锁等待菜单选择；显示文件夹前重新核对当前根、代际与身份。
func (s *Service) openNoteMenu(ctx context.Context, in NoteMenuInput) (any, error) {
	tok := s.captureRoot()
	if _, err := s.notePathForTarget(tok, in); err != nil {
		return nil, err
	}
	var action string
	show := func() {
		if full, err := s.notePathForTarget(tok, in); err == nil {
			showInFolder(full)
		}
	}
	menu := noteMenu(show, &action)
	popupNoteMenu(menu, ctx, max(in.X, 0), max(in.Y, 0))
	return action, nil
}

// popupNoteMenu 测试可替换它，在不弹原生菜单的情况下验证菜单等待期间锁已释放与点击时重核对路径。
var popupNoteMenu = func(menu *mygo.Menu, ctx context.Context, x, y int) {
	menu.PopupAt(mygo.CallerWindow(ctx), x, y)
}

// notePathForTarget 在短暂持锁下按 (path, id, gen) 核对目标仍是当前库里这一篇、文件身份仍匹配。
func (s *Service) notePathForTarget(tok rootToken, in NoteMenuInput) (string, error) {
	s.saveMu.Lock()
	defer s.saveMu.Unlock()
	root, rel, err := s.resolveNoteTarget(tok, in.Gen, in.ID, in.Path)
	if errors.Is(err, errNoRoot) {
		return "", library.ErrUnavailable
	}
	if err != nil {
		return "", err
	}
	if _, err := loadNote(root, rel, in.ID); err != nil {
		return "", err
	}
	return filepath.Join(root, filepath.FromSlash(rel)), nil
}

// noteMenu 是笔记右键的四项。Click 在主线程、菜单关闭前跑：只记动作或显示文件夹，不做写盘。
func noteMenu(show func(), action *string) *mygo.Menu {
	pick := func(a string) func(*mygo.MenuItem, *mygo.Window) {
		return func(*mygo.MenuItem, *mygo.Window) { *action = a }
	}
	return mygo.NewMenu([]*mygo.MenuItem{
		{Label: "编辑", Click: pick("edit")},
		{Label: "复制一份", Click: pick("duplicate")},
		{Label: "删除", Click: pick("delete")},
		{Label: "在文件夹中显示", Click: func(*mygo.MenuItem, *mygo.Window) { show() }},
	})
}
