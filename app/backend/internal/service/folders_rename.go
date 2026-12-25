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

// RenameFolder 在同深度重命名文件夹：先核验确认指纹与外部引用，再改目录名；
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
	}
	inners := make([]*renameInner, 0, len(scan.noteRels))
	for _, oldInner := range scan.noteRels {
		loaded, err := loadNoteAt(root, oldInner)
		if err != nil {
			return nil, err
		}
		newInner := path.Join(newRel, relRest(oldInner, rel))
		inners = append(inners, &renameInner{oldRel: oldInner, newRel: newInner, loaded: loaded, content: loaded.note})
	}
	syncPoint("RenameFolder:before-rename")
	if err := verifyFolderUnchanged(full, rel, scan.fingerprint); err != nil {
		return nil, err
	}
	newFull := filepath.Join(root, filepath.FromSlash(newRel))
	if err := moveDir(full, newFull); err != nil {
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
		n.MTime = inner.loaded.info.ModTime().UnixMilli()
		size := len(inner.loaded.data)
		s.recordMovedNote(root, inner.oldRel, inner.newRel, n, size)
		log.Debug("Moved", zap.String("path", inner.newRel), zap.Int("size", size))
		result := n
		moved = append(moved, MovedItem{Kind: "note", From: inner.oldRel, To: inner.newRel, Note: &result})
	}
	return RenameFolderData{Moved: moved}, nil
}
