package service

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"

	"go.uber.org/zap"

	"tangzhi/internal/logx"
	"tangzhi/internal/note"
	"tangzhi/internal/txn"
)

// MoveItems 移动笔记与文件夹：锁内一次核验，笔记在事务里改路径，文件夹先改目录名再在事务里固定 id/改写引用；
// 全部成功后才更新索引与监听基线。
func (s *Service) MoveItems(in MoveItemsInput) Result {
	return wrap("MoveItems", func() (any, error) { return s.moveItems(in) })
}

type dirMove struct {
	rel, newRel string
	full        string
	newFull     string
}

func rollbackDirMoves(moved []dirMove, cause error) error {
	var failed []string
	errsList := []error{cause}
	log := logx.For(logx.Store)
	for i := len(moved) - 1; i >= 0; i-- {
		if err := moveDir(moved[i].newFull, moved[i].full); err != nil {
			failed = append(failed, moved[i].newRel)
			log.Warn("MovePartial", zap.String("path", moved[i].newRel), logx.SysCode(err))
			errsList = append(errsList, errRestoreFailed)
		}
	}
	if len(failed) > 0 {
		return &restoreFailedError{err: errors.Join(errsList...), detail: strings.Join(failed, "\n")}
	}
	return nil
}

func (s *Service) moveItems(in MoveItemsInput) (any, error) {
	tok := s.captureRoot()
	syncPoint("MoveItems:captured")
	s.saveMu.Lock()
	defer s.saveMu.Unlock()
	inputs, err := s.prepareTransfer(tok, in.Gen, in.Dest, in.Items, true)
	if err != nil {
		return nil, err
	}
	plan, err := s.planMove(inputs)
	if err != nil {
		return nil, err
	}
	if len(plan.conflicts) > 0 {
		return nil, &nameTakenError{path: strings.Join(plan.conflicts, "\n")}
	}
	if len(plan.unresolved) > 0 || len(plan.externalRefs) > 0 {
		return nil, referenceBlockedError(plan.unresolved, plan.externalRefs)
	}
	// 规划期间夹内可能被外部改动（新增文件/笔记尚未固定 id 或改写引用）；改名之前重扫，指纹不符整批不动。
	syncPoint("MoveItems:before-rename-check")
	for _, f := range plan.folders {
		if f.noop {
			continue
		}
		if err := verifyFolderUnchanged(f.source.full, f.source.rel, f.source.scan.fingerprint); err != nil {
			return nil, err
		}
	}
	root := inputs.root

	var moved []dirMove
	for _, f := range plan.folders {
		if f.noop {
			continue
		}
		if err := moveDir(f.source.full, f.newFull); err != nil {
			cause := writeError(err)
			if errors.Is(err, fs.ErrExist) {
				cause = &nameTakenError{path: f.newRel}
			}
			if len(moved) == 0 {
				return nil, cause
			}
			if rb := rollbackDirMoves(moved, cause); rb != nil {
				return nil, rb
			}
			return nil, fmt.Errorf("%w: %w", txn.ErrRolledBack, cause)
		}
		moved = append(moved, dirMove{rel: f.source.rel, newRel: f.newRel, full: f.source.full, newFull: f.newFull})
	}

	tx := txn.Begin(root)
	for _, f := range plan.folders {
		if f.noop {
			continue
		}
		for _, inner := range f.inner {
			if inner.write {
				tx.Replace(inner.newRel, inner.out, inner.loaded.sum)
			}
		}
	}
	for _, n := range plan.notes {
		if n.noop {
			continue
		}
		tx.PutNew(n.newRel, n.out)
		tx.Remove(n.source.rel, n.source.loaded.sum)
	}
	syncPoint("MoveItems:before-commit")
	superseded, mtimes, err := tx.Commit()
	if err != nil {
		if len(moved) > 0 {
			if rb := rollbackDirMoves(moved, err); rb != nil {
				return nil, rb
			}
		}
		switch {
		case errors.Is(err, txn.ErrRollbackFailed):
			return nil, err
		case errors.Is(err, fs.ErrExist):
			return nil, &nameTakenError{path: firstExistingTarget(root, plan)}
		default:
			return nil, err
		}
	}
	dropSuperseded(superseded)

	log := logx.For(logx.Store)
	movedItems := make([]MovedItem, 0, len(plan.folders)+len(plan.notes))
	for _, f := range plan.folders {
		if f.noop {
			movedItems = append(movedItems, MovedItem{Kind: "folder", From: f.source.rel, To: f.source.rel, NoOp: true})
			continue
		}
		movedItems = append(movedItems, MovedItem{Kind: "folder", From: f.source.rel, To: f.newRel})
		for _, inner := range f.inner {
			n := inner.content
			n.Path = inner.newRel
			n.Title = note.Title(inner.newRel)
			size := len(inner.loaded.data)
			if inner.write {
				n.MTime = mtimes[inner.newRel]
				size = len(inner.out)
			} else {
				n.MTime = inner.loaded.info.ModTime().UnixMilli()
			}
			s.recordMovedNote(root, n.ID, inner.oldRel, inner.newRel, n, size)
			log.Debug("Moved", zap.String("id", n.ID), zap.String("path", inner.newRel), zap.Int("size", size))
			result := n
			movedItems = append(movedItems, MovedItem{Kind: "note", ID: n.ID, From: inner.oldRel, To: inner.newRel, Note: &result})
		}
	}
	for _, n := range plan.notes {
		if n.noop {
			result := n.content
			result.Path = n.source.rel
			result.Title = note.Title(n.source.rel)
			result.MTime = n.source.loaded.info.ModTime().UnixMilli()
			movedItems = append(movedItems, MovedItem{Kind: "note", ID: result.ID, From: n.source.rel, To: n.source.rel, NoOp: true, Note: &result})
			continue
		}
		result := n.content
		result.Path = n.newRel
		result.Title = note.Title(n.newRel)
		result.MTime = mtimes[n.newRel]
		s.recordMovedNote(root, result.ID, n.source.rel, n.newRel, result, len(n.out))
		log.Debug("Moved", zap.String("id", result.ID), zap.String("path", n.newRel), zap.Int("size", len(n.out)))
		movedItems = append(movedItems, MovedItem{Kind: "note", ID: result.ID, From: n.source.rel, To: n.newRel, Note: &result})
	}
	return MoveItemsData{Moved: movedItems}, nil
}

func firstExistingTarget(root string, plan *movePlan) string {
	var first string
	check := func(rel string) bool {
		if first == "" {
			first = rel
		}
		_, err := os.Lstat(filepath.Join(root, filepath.FromSlash(rel)))
		return err == nil
	}
	for _, f := range plan.folders {
		if !f.noop && check(f.newRel) {
			return f.newRel
		}
	}
	for _, n := range plan.notes {
		if !n.noop && check(n.newRel) {
			return n.newRel
		}
	}
	if first != "" {
		return first
	}
	return cleanRelSlash(plan.inputs.destRel)
}
