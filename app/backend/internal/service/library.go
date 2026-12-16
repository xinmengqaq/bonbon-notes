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

// notesDir 是应用自己新建的笔记落的地方；用户已有的 md 可以在库根下任何位置。
const notesDir = "notes"

// list 跳过读不了的篇：一篇坏文件不该拖垮整个列表；暂时读不了的路径记下来让 watch 重试。
func (s *Service) list() (any, error) {
	// 和写操作、外部改动轮询排队：扫描出的索引与内容必须对得上当时的磁盘。
	s.saveMu.Lock()
	defer s.saveMu.Unlock()
	s.mu.Lock()
	root := s.root
	s.mu.Unlock()
	if root == nil {
		return []note.Note{}, nil // 还没选库根不是失败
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
		// 先 stat 再读：mtime 不会比读到的正文新，保存时的外部改动检查才漏不过去。
		info, err := os.Stat(full)
		if err != nil {
			log.Warn("ReadNote", zap.String("path", rel), logx.SysCode(err))
			if !errors.Is(err, fs.ErrNotExist) {
				unreadable = append(unreadable, rel)
				keepPrev(rel)
			}
			continue
		}
		data, err := readFileHook(full)
		if err != nil {
			log.Warn("ReadNote", zap.String("path", rel), logx.SysCode(err))
			if !errors.Is(err, fs.ErrNotExist) {
				unreadable = append(unreadable, rel)
				keepPrev(rel)
			}
			continue
		}
		n := note.Parse(rel, data, info.ModTime())
		notes = append(notes, n)
		paths[n.ID] = append(paths[n.ID], rel)
		seen[rel] = n
	}
	s.setIndex(*root, paths, seen)
	if len(unreadable) > 0 && s.watcher != nil {
		s.watcher.MarkRetry(*root, unreadable)
	}
	return notes, nil
}

// setIndex 只在根没变时发布：扫描期间用户换了库，这份索引就不属于新根。
func (s *Service) setIndex(root string, paths map[string][]string, seen map[string]note.Note) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.root != nil && *s.root == root {
		s.paths, s.seen = paths, seen
	}
}

func (s *Service) setPaths(root string, paths map[string][]string) {
	s.setIndex(root, paths, map[string]note.Note{})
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

	// 和保存排同一个队，再核对发起时的库根：换库之后不能拿旧请求写新库。
	s.saveMu.Lock()
	defer s.saveMu.Unlock()
	root, err := s.currentRootForToken(tok)
	if errors.Is(err, errNoRoot) {
		return nil, library.ErrUnavailable
	}
	if err != nil {
		return nil, err
	}
	id, err := s.freshID()
	if err != nil {
		return nil, err
	}
	at := s.now()
	n := note.Note{Meta: note.Meta{ID: id, Tags: cleaned, Created: at.UTC(), Updated: at.UTC()}}
	var cover *media.File
	if coverSrc != nil {
		f, err := media.Prepare(media.Cover, id, coverSrc, at)
		if err != nil {
			return nil, err
		}
		cover = &f
	}
	if err := os.MkdirAll(filepath.Join(root, notesDir), 0o755); err != nil {
		return nil, writeError(err)
	}
	return s.writeNew(root, notesDir, stem, "Created", n, cover, nil)
}

// duplicate 复制正文、标签与封面副本，写新 md 和封面到同一个事务。
func (s *Service) duplicate(id string) (any, error) {
	tok := s.captureRoot()
	syncPoint("Duplicate:captured")
	s.saveMu.Lock()
	defer s.saveMu.Unlock()
	root, rel, err := s.resolveNoteForToken(tok, id)
	if errors.Is(err, errNoRoot) {
		return nil, library.ErrUnavailable
	}
	if err != nil {
		return nil, err
	}
	loaded, err := loadNote(root, rel, id)
	if err != nil {
		return nil, err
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
		if cur.info.ModTime().UnixMilli() != loaded.info.ModTime().UnixMilli() || !sameNoteContent(cur.note, src) {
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
	info, err := os.Stat(full)
	if err != nil {
		log.Warn("CopyCover", zap.String("path", rel), logx.SysCode(err))
		return media.File{}, false
	}
	if info.IsDir() {
		log.Debug("CopyCover", zap.String("path", rel))
		return media.File{}, false
	}
	data, err := readFileHook(full)
	if err != nil {
		log.Warn("CopyCover", zap.String("path", rel), logx.SysCode(err))
		return media.File{}, false
	}
	return media.CoverFromBytes(newID, data)
}

// del 让 md 与自己的封面各进一次回收站；封面先走，md 失败时把封面挪回来。
// 外部路径的封面不碰：那不是应用写的。
func (s *Service) del(id string) (any, error) {
	tok := s.captureRoot()
	syncPoint("Delete:captured")
	s.saveMu.Lock()
	defer s.saveMu.Unlock()
	root, rel, err := s.resolveNoteForToken(tok, id)
	if errors.Is(err, errNoRoot) {
		return nil, library.ErrUnavailable
	}
	if err != nil {
		return nil, err
	}
	loaded, err := loadNote(root, rel, id)
	if err != nil {
		return nil, err
	}
	n := loaded.note
	full := filepath.Join(root, filepath.FromSlash(rel))
	log := logx.For(logx.Store)
	var coverFull, coverTrashed string
	coverMoved := false
	if n.Cover != "" && media.OwnsCover(id, n.Cover) {
		coverFull = filepath.Join(root, filepath.FromSlash(n.Cover))
		// 同名目录是用户的东西，不往回收站送；只处理文件。
		switch coverInfo, err := os.Lstat(coverFull); {
		case err == nil && !coverInfo.IsDir():
			to, err := trashItem(coverFull)
			if err != nil {
				return nil, fmt.Errorf("%w: %w", errTrashFailed, err)
			}
			coverTrashed, coverMoved = to, true
			log.Debug("TrashedCover", zap.String("id", id), zap.String("path", n.Cover))
		case err != nil && !errors.Is(err, fs.ErrNotExist):
			// 认不出封面在不在就先别删 md：md 删了封面还在，回滚不了。
			return nil, fmt.Errorf("%w: %w", errTrashFailed, err)
		}
	}
	if _, err := trashItem(full); err != nil {
		if coverMoved {
			// shortcut: 回滚只能把回收站返回的路径 rename 回来；跨卷或已被清理的回收站会失败，
			// 这时报 2008 让用户去回收站处理，没有别的还原手段。
			if rerr := os.Rename(coverTrashed, coverFull); rerr != nil {
				return nil, fmt.Errorf("%w: %w", errRestoreFailed, rerr)
			}
		}
		return nil, fmt.Errorf("%w: %w", errTrashFailed, err)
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

// writeNew 在 root 的 dir 里按重名规则给 stem 挑名字，写一份新 md 并加进索引。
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
	if current := s.paths[id]; len(current) == 1 && current[0] == rel {
		return
	}
	paths := make(map[string][]string, len(s.paths)+1)
	for k, v := range s.paths {
		paths[k] = v
	}
	paths[id] = []string{rel}
	s.paths = paths
}

// dropPath 只在索引仍指向这条路径时移除；中间被 List 重扫过就 no-op，不动别人的索引。
func (s *Service) dropPath(root, id, rel string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.root == nil || *s.root != root {
		return
	}
	if current := s.paths[id]; len(current) != 1 || current[0] != rel {
		return
	}
	paths := make(map[string][]string, len(s.paths))
	for k, v := range s.paths {
		if k != id {
			paths[k] = v
		}
	}
	s.paths = paths
}

// NoteMenuInput 是 OpenNoteMenu 的入参；X/Y 是页面坐标（CSS 像素），菜单开在右键处。
type NoteMenuInput struct {
	ID string `json:"id"`
	X  int    `json:"x"`
	Y  int    `json:"y"`
}

// showInFolder 测试替换它；正常构建打开系统文件管理器并选中文件。
var showInFolder = mygo.Shell.ShowItemInFolder

// openNoteMenu 弹出笔记的原生右键菜单，返回选中的动作；空串表示没选。
// 只在读一致路径快照时短暂持锁，不持锁等待菜单选择；显示文件夹前重新核对当前根与身份。
func (s *Service) openNoteMenu(ctx context.Context, in NoteMenuInput) (any, error) {
	if _, err := s.currentNotePath(in.ID); err != nil {
		return nil, err
	}
	var action string
	show := func() {
		if full, err := s.currentNotePath(in.ID); err == nil {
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

// currentNotePath 在短暂持锁下核对 id 仍是当前库里唯一一篇、文件身份仍匹配。
func (s *Service) currentNotePath(id string) (string, error) {
	s.saveMu.Lock()
	defer s.saveMu.Unlock()
	s.mu.Lock()
	if s.root == nil {
		s.mu.Unlock()
		return "", library.ErrUnavailable
	}
	root := *s.root
	rels := s.paths[id]
	if len(rels) == 0 {
		s.mu.Unlock()
		return "", errNoteNotFound
	}
	if len(rels) > 1 {
		s.mu.Unlock()
		return "", errAmbiguousID
	}
	rel := rels[0]
	s.mu.Unlock()
	loaded, err := loadNote(root, rel, id)
	if err != nil {
		return "", err
	}
	_ = loaded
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
