package service

import (
	"context"
	"errors"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"slices"

	"github.com/egoist/mygo"
	"go.uber.org/zap"

	"tangzhi/internal/library"
	"tangzhi/internal/logx"
	"tangzhi/internal/note"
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
func (s *Service) list() (any, error) { return s.scanLibrary(fullNotes) }
func (s *Service) scanLibrary(mode libraryView) (any, error) {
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
			if mode == directoryOnly {
				prev = prev.IndexEntry()
			}
			notes = append(notes, prev)
			paths[prev.ID] = append(paths[prev.ID], rel)
			seen[rel] = prev
		}
	}
	for batch := range slices.Chunk(rels, 32) {
		results := readLibraryBatch(*root, batch, mode)
		for i, rel := range batch {
			n, err := results[i].note, results[i].err
			if err != nil {
				log.Warn("ReadNote", zap.String("path", rel), logx.SysCode(err))
				if !errors.Is(err, fs.ErrNotExist) {
					if mode == fullNotes && prevSeen[rel].Indexed() {
						return nil, readError(err)
					}
					unreadable = append(unreadable, rel)
					keepPrev(rel)
				}
				continue
			}
			notes = append(notes, n)
			paths[n.ID] = append(paths[n.ID], rel)
			seen[rel] = n
		}
	}
	s.setIndex(*root, gen, paths, seen, mode)
	if len(unreadable) > 0 && s.watcher != nil {
		s.watcher.MarkRetry(*root, unreadable)
	}
	if mode == directoryOnly {
		return catalogOf(gen, notes), nil
	}
	return ListData{Gen: gen, Notes: notes}, nil
}

// setIndex 只在根与代际没变时发布：扫描期间用户换了库，这份索引就不属于新根。
func (s *Service) setIndex(root string, gen uint64, paths map[string][]string, seen map[string]note.Note, mode libraryView) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.root != nil && *s.root == root && s.rootGen == gen {
		s.paths, s.seen = paths, seen
		s.catalogMode = mode == directoryOnly
	}
}

func (s *Service) setPaths(root string, gen uint64, paths map[string][]string) {
	s.setIndex(root, gen, paths, map[string]note.Note{}, fullNotes)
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
