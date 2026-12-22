package service

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"strings"

	"go.uber.org/zap"

	"tangzhi/internal/library"
	"tangzhi/internal/logx"
	"tangzhi/internal/note"
	"tangzhi/internal/txn"
)

// ---- 复制 ----

// CopyItemsInput 是 CopyItems 的入参：目标目录、要复制的笔记或文件夹与发起时的库代际。
type CopyItemsInput struct {
	Gen   uint64       `json:"gen"`
	Dest  string       `json:"dest"`
	Items []ItemTarget `json:"items"`
}

// CopiedFolder 是新建的文件夹副本：源相对路径与自动编号后的新相对路径。
type CopiedFolder struct {
	From string `json:"from"`
	To   string `json:"to"`
}

// CopyItemsData 是 CopyItems 的返回数据：新建的文件夹副本与全部新笔记（夹内笔记在前，顶层笔记在后）。
type CopyItemsData struct {
	Folders []CopiedFolder `json:"folders,omitempty"`
	Notes   []note.Note    `json:"notes"`
}

// CopyItems 复制笔记与文件夹到目标目录：笔记新 id/标签/独立封面，文件夹完整暂存核对后一次发布，失败不留半成品。
func (s *Service) CopyItems(in CopyItemsInput) Result {
	return wrap("CopyItems", func() (any, error) { return s.copyItems(in) })
}

type copiedFolderRecord struct {
	rel         string
	full        string
	fingerprint string
}

func (s *Service) copyItems(in CopyItemsInput) (any, error) {
	tok := s.captureRoot()
	syncPoint("CopyItems:captured")
	s.saveMu.Lock()
	defer s.saveMu.Unlock()
	inputs, err := s.prepareTransfer(tok, in.Gen, in.Dest, in.Items, false)
	if err != nil {
		return nil, err
	}
	plan, err := s.planCopy(inputs, false)
	if err != nil {
		return nil, err
	}
	if len(plan.unresolved) > 0 {
		return nil, referenceBlockedError(plan.unresolved)
	}
	root := inputs.root
	stagedBase := filepath.Join(root, filepath.FromSlash(library.StagedDir))
	if err := os.MkdirAll(stagedBase, 0o755); err != nil {
		return nil, writeError(err)
	}
	stagedDirs := make([]string, len(plan.folders))
	stagedPrints := make([]string, len(plan.folders))
	var published []copiedFolderRecord
	log := logx.For(logx.Store)
	cleanup := func() []string {
		var failed []string
		for i := len(published) - 1; i >= 0; i-- {
			rec := published[i]
			// 只删除仍是本次发布内容的目录；发布后外部写入或替换目录时保留现场，返回 2008。
			if err := verifyFolderUnchanged(rec.full, rec.rel, rec.fingerprint); err != nil {
				failed = append(failed, rec.rel)
				log.Warn("CopyPartial", zap.String("path", rec.rel), logx.SysCode(err))
				continue
			}
			if err := removeTree(rec.full); err != nil {
				failed = append(failed, rec.rel)
				log.Warn("CopyPartial", zap.String("path", rec.rel), logx.SysCode(err))
			}
		}
		published = nil
		for i, dir := range stagedDirs {
			if dir == "" {
				continue
			}
			if err := removeTree(dir); err != nil {
				rel := path.Join(library.StagedDir, filepath.Base(dir))
				failed = append(failed, rel)
				log.Warn("CopyPartial", zap.String("path", rel), logx.SysCode(err))
			}
			stagedDirs[i] = ""
		}
		return failed
	}
	rollback := func(cause error) error {
		hadPublished := len(published) > 0
		failed := cleanup()
		if len(failed) > 0 {
			return &restoreFailedError{err: errors.Join(cause, errRestoreFailed), detail: strings.Join(failed, "\n")}
		}
		if hadPublished {
			return fmt.Errorf("%w: %w", txn.ErrRolledBack, cause)
		}
		return cause
	}
	for i, cf := range plan.folders {
		syncPoint("CopyItems:before-stage")
		stageDir, err := os.MkdirTemp(stagedBase, "copy-")
		if err != nil {
			return nil, rollback(writeError(err))
		}
		_ = os.Chmod(stageDir, 0o755)
		stagedDirs[i] = stageDir
		if err := stageFolderCopy(root, cf, stageDir); err != nil {
			return nil, rollback(err)
		}
		stagedScan, err := scanFolder(stageDir, cf.newRel)
		if err != nil {
			return nil, rollback(folderScanError(cf.newRel, err))
		}
		stagedPrints[i] = stagedScan.fingerprint
	}
	for _, n := range plan.notes {
		full := filepath.Join(root, filepath.FromSlash(n.source.rel))
		if err := checkLoaded(full, n.source.loaded); err != nil {
			return nil, rollback(err)
		}
	}
	for i, cf := range plan.folders {
		syncPoint("CopyItems:before-publish")
		finalFull := filepath.Join(root, filepath.FromSlash(cf.newRel))
		if err := placeNewDir(stagedDirs[i], finalFull); err != nil {
			cause := writeError(err)
			if errors.Is(err, fs.ErrExist) {
				cause = &nameTakenError{path: cf.newRel}
			}
			return nil, rollback(cause)
		}
		stagedDirs[i] = ""
		published = append(published, copiedFolderRecord{rel: cf.newRel, full: finalFull, fingerprint: stagedPrints[i]})
	}

	hasCover := false
	for _, cf := range plan.folders {
		for _, inner := range cf.inner {
			if inner.cover != nil {
				hasCover = true
			}
		}
	}
	for _, n := range plan.notes {
		if n.cover != nil {
			hasCover = true
		}
	}
	if hasCover {
		if err := os.MkdirAll(filepath.Join(root, filepath.FromSlash(library.CoversDir)), 0o755); err != nil {
			return nil, rollback(writeError(err))
		}
	}
	tx := txn.Begin(root)
	for _, cf := range plan.folders {
		for _, inner := range cf.inner {
			if inner.cover != nil {
				tx.PutNew(inner.cover.Rel, inner.cover.Data)
			}
		}
	}
	for _, n := range plan.notes {
		if n.cover != nil {
			tx.PutNew(n.cover.Rel, n.cover.Data)
		}
		tx.PutNew(n.newRel, n.out)
	}
	syncPoint("CopyItems:before-commit")
	superseded, mtimes, err := tx.Commit()
	if err != nil {
		if errors.Is(err, fs.ErrExist) && !errors.Is(err, txn.ErrRollbackFailed) {
			failed := cleanup()
			if len(failed) > 0 {
				return nil, &restoreFailedError{err: errors.Join(err, errRestoreFailed), detail: strings.Join(failed, "\n")}
			}
			return nil, &nameTakenError{path: firstExistingCopyTarget(root, plan)}
		}
		return nil, rollback(err)
	}
	dropSuperseded(superseded)

	folders := make([]CopiedFolder, 0, len(plan.folders))
	notes := make([]note.Note, 0, len(plan.notes))
	for _, cf := range plan.folders {
		folders = append(folders, CopiedFolder{From: cf.source.rel, To: cf.newRel})
		for _, inner := range cf.inner {
			n := inner.content
			n.Path = inner.newRel
			n.Title = note.Title(inner.newRel)
			n.MTime = inner.mtime
			s.addPath(root, n.ID, inner.newRel)
			s.rememberOwn(root, inner.newRel, n, len(inner.out))
			log.Debug("Copied", zap.String("id", n.ID), zap.String("path", inner.newRel), zap.Int("size", len(inner.out)))
			notes = append(notes, n)
		}
	}
	for _, cn := range plan.notes {
		n := cn.content
		n.Path = cn.newRel
		n.Title = note.Title(cn.newRel)
		n.MTime = mtimes[cn.newRel]
		s.addPath(root, n.ID, cn.newRel)
		s.rememberOwn(root, cn.newRel, n, len(cn.out))
		log.Debug("Copied", zap.String("id", n.ID), zap.String("path", cn.newRel), zap.Int("size", len(cn.out)))
		notes = append(notes, n)
	}
	var outFolders []CopiedFolder
	if len(folders) > 0 {
		outFolders = folders
	}
	return CopyItemsData{Folders: outFolders, Notes: notes}, nil
}

func copyConflictRel(plan *copyPlan) string {
	if len(plan.notes) > 0 {
		return plan.notes[0].newRel
	}
	if len(plan.folders) > 0 {
		return plan.folders[0].newRel
	}
	return ""
}

// firstExistingCopyTarget 在失败清理后找出实际仍存在的计划目标：外部占用了靠后的目标时 detail 指向它。
func firstExistingCopyTarget(root string, plan *copyPlan) string {
	var first string
	check := func(rel string) bool {
		if rel == "" {
			return false
		}
		if first == "" {
			first = rel
		}
		_, err := os.Lstat(filepath.Join(root, filepath.FromSlash(rel)))
		return err == nil
	}
	for _, cf := range plan.folders {
		for _, inner := range cf.inner {
			if inner.cover != nil && check(inner.cover.Rel) {
				return inner.cover.Rel
			}
		}
	}
	for _, n := range plan.notes {
		if n.cover != nil && check(n.cover.Rel) {
			return n.cover.Rel
		}
		if check(n.newRel) {
			return n.newRel
		}
	}
	for _, cf := range plan.folders {
		if check(cf.newRel) {
			return cf.newRel
		}
	}
	if first != "" {
		return first
	}
	return copyConflictRel(plan)
}
