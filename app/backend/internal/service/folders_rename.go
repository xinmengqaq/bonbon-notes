package service

import (
	"errors"
	"io/fs"
	"path"
	"path/filepath"
	"strings"

	"go.uber.org/zap"

	"tangzhi/internal/library"
	"tangzhi/internal/logx"
	"tangzhi/internal/note"
	"tangzhi/internal/txn"
)

// RenameFolderInput 是 RenameFolder 的入参：库根相对目录路径、新名称、确认指纹与发起时的库代际。
type RenameFolderInput struct {
	Path        string `json:"path"`
	Name        string `json:"name"`
	Fingerprint string `json:"fingerprint"`
	Gen         uint64 `json:"gen"`
}

// RenameFolderData 是 RenameFolder 的返回数据：文件夹旧/新路径与每篇夹内笔记的旧/新路径和更新后的 Note。
type RenameFolderData struct {
	Moved []MovedItem `json:"moved"`
}

// renameTxnCommit 固定 id 的事务提交入口；测试替换它注入回滚/失败，正常构建直接调用 txn.Commit。
var renameTxnCommit = func(tx *txn.Tx) ([]string, map[string]int64, error) {
	return tx.Commit()
}

// RenameFolder 在同深度重命名文件夹：先核验确认指纹并固定夹内无显式 id 笔记的 id（同一事务），再改目录名；
// 有外部笔记引用夹内资源或目录不安全时整夹不动。
func (s *Service) RenameFolder(in RenameFolderInput) Result {
	return wrap("RenameFolder", func() (any, error) { return s.renameFolder(in) })
}

func (s *Service) renameFolder(in RenameFolderInput) (any, error) {
	stem, err := note.CleanTitle(in.Name)
	if err != nil {
		return nil, err
	}
	tok := s.captureRoot()
	syncPoint("RenameFolder:captured")
	s.saveMu.Lock()
	defer s.saveMu.Unlock()
	root, err := s.currentRootForToken(tok)
	if err != nil {
		return nil, err
	}
	if in.Gen == 0 || in.Gen != tok.gen {
		return nil, errStaleRoot
	}
	if in.Fingerprint == "" {
		return nil, errNoteNotFound
	}
	rel, full, err := resolveFolderNoLink(root, in.Path)
	if err != nil {
		return nil, folderPathError(in.Path, err)
	}
	scan, err := scanFolder(full, rel)
	if err != nil {
		return nil, folderScanError(rel, err)
	}
	if scan.fingerprint != in.Fingerprint {
		return nil, withDetail(errExternallyChanged, rel)
	}
	oldBase := path.Base(rel)
	if strings.EqualFold(stem, oldBase) {
		return RenameFolderData{Moved: []MovedItem{{Kind: "folder", From: rel, To: rel, NoOp: true}}}, nil
	}
	parent := cleanRelSlash(path.Dir(rel))
	newRel := path.Join(parent, stem)
	if library.IsAppPath(newRel) {
		return nil, &nameTakenError{path: newRel}
	}
	taken, err := library.TakenIn(root, parent)
	if err != nil {
		return nil, readError(err)
	}
	if taken(newRel) {
		return nil, &nameTakenError{path: newRel}
	}
	externalRefs, err := s.externalNotesReferencing(root, []string{rel}, nil)
	if err != nil {
		return nil, err
	}
	if len(externalRefs) > 0 {
		return nil, referenceBlockedError(externalRefs)
	}

	type renameInner struct {
		oldRel  string
		newRel  string
		loaded  loadedNote
		content note.Note
		out     []byte
		write   bool
	}
	indexed := s.indexedIDs(root)
	inners := make([]*renameInner, 0, len(scan.noteRels))
	for _, oldInner := range scan.noteRels {
		loaded, err := loadNoteAt(root, oldInner)
		if err != nil {
			return nil, err
		}
		if id, ok := indexed[oldInner]; ok && id != loaded.note.ID {
			return nil, errExternallyChanged
		}
		newInner := path.Join(newRel, relRest(oldInner, rel))
		item := &renameInner{oldRel: oldInner, newRel: newInner, loaded: loaded, content: loaded.note}
		if loaded.note.ID == note.DerivedID(oldInner) {
			out, err := note.Render(loaded.note)
			if err != nil {
				return nil, err
			}
			item.out = out
			item.write = true
		}
		inners = append(inners, item)
	}
	// 先在一个事务里固定 id：目录改名后派生 id 会随路径变化，页签与草稿按同一身份迁移。
	tx := txn.Begin(root)
	for _, inner := range inners {
		if inner.write {
			tx.Replace(inner.oldRel, inner.out, inner.loaded.sum)
		}
	}
	syncPoint("RenameFolder:before-commit")
	if err := verifyFolderUnchanged(full, rel, scan.fingerprint); err != nil {
		return nil, err
	}
	superseded, mtimes, err := renameTxnCommit(tx)
	if err != nil {
		return nil, err
	}
	dropSuperseded(superseded)
	rememberPinned := func() {
		for _, inner := range inners {
			if !inner.write {
				continue
			}
			n := inner.content
			n.Path = inner.oldRel
			n.Title = note.Title(inner.oldRel)
			n.MTime = mtimes[inner.oldRel]
			s.rememberOwn(root, inner.oldRel, n, len(inner.out))
		}
	}
	newFull := filepath.Join(root, filepath.FromSlash(newRel))
	syncPoint("RenameFolder:before-rename")
	after, err := rescanFolder(full, rel)
	if err != nil {
		rememberPinned()
		return nil, err
	}
	allowed := make(map[string]bool, len(inners))
	for _, inner := range inners {
		if inner.write {
			allowed[relRest(inner.oldRel, rel)] = true
		}
	}
	if !sameFolderExcept(scan, after, allowed) {
		rememberPinned()
		return nil, withDetail(errExternallyChanged, rel)
	}
	if err := moveDir(full, newFull); err != nil {
		// id 已固定但目录名未变：更新旧路径的自写基线，避免下一轮把本次写入误报成外部改动。
		rememberPinned()
		if errors.Is(err, fs.ErrExist) {
			return nil, &nameTakenError{path: newRel}
		}
		return nil, writeError(err)
	}
	moved := make([]MovedItem, 0, 1+len(inners))
	moved = append(moved, MovedItem{Kind: "folder", From: rel, To: newRel})
	log := logx.For(logx.Store)
	for _, inner := range inners {
		n := inner.content
		n.Path = inner.newRel
		n.Title = note.Title(inner.newRel)
		size := len(inner.loaded.data)
		if inner.write {
			n.MTime = mtimes[inner.oldRel]
			size = len(inner.out)
		} else {
			n.MTime = inner.loaded.info.ModTime().UnixMilli()
		}
		s.recordMovedNote(root, n.ID, inner.oldRel, inner.newRel, n, size)
		log.Debug("Moved", zap.String("id", n.ID), zap.String("path", inner.newRel), zap.Int("size", size))
		result := n
		moved = append(moved, MovedItem{Kind: "note", ID: n.ID, From: inner.oldRel, To: inner.newRel, Note: &result})
	}
	return RenameFolderData{Moved: moved}, nil
}
