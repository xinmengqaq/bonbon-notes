package txn

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"

	"tangzhi/internal/atomic"
	"tangzhi/internal/library"
)

// Action 是本次恢复对一份账本实际做的事：RolledBack=false 表示前滚（清理完成账本）。
type Action struct {
	ID         string
	RolledBack bool
}

// Recovery 记录一次 Recover 做完/做过的动作；多份账本混合时不覆盖彼此结果。
type Recovery struct {
	Actions       []Action
	CleanedStaged int
}

func (r Recovery) RolledBack() bool {
	for _, a := range r.Actions {
		if a.RolledBack {
			return true
		}
	}
	return false
}

func (r Recovery) Recovered() bool {
	return len(r.Actions) > 0 || r.CleanedStaged > 0
}

type targetState int

const (
	stateAbsent targetState = iota
	stateNew
	stateOld
	stateExternal
)

var errMissingOldEvidence = errors.New("txn: the journal has no original-version evidence")

// readDir 测试可注入列目录失败，验证恢复保留原始错误链并停止清理。
var readDir = os.ReadDir

type dirs struct {
	staged  string
	journal string
}

var currentDirs = dirs{staged: StagedDir, journal: JournalDir}
var legacyDirs = dirs{staged: library.LegacyStagedDir, journal: library.LegacyJournalDir}

// Recover 检查整笔事务后才动手：目标全已是事务最终状态就前滚；否则安全回滚。
// 只有确认没有待恢复账本后才清理无主暂存；任何账本读不了或无法判定归属都保留材料并返回 ErrRollbackFailed。
func Recover(root string) (Recovery, error) {
	return recoverIn(root, currentDirs)
}

// RecoverLegacy 只处理 0.1.0 的 .staged/.journal；成功后由调用方清掉空的旧目录。
func RecoverLegacy(root string) (Recovery, error) {
	return recoverIn(root, legacyDirs)
}

func recoverIn(root string, d dirs) (Recovery, error) {
	var rec Recovery
	dir := filepath.Join(root, d.journal)
	if info, statErr := os.Stat(dir); statErr == nil && !info.IsDir() {
		return rec, fmt.Errorf("%w: %s is not a directory", ErrRollbackFailed, d.journal)
	} else if statErr != nil && !errors.Is(statErr, fs.ErrNotExist) {
		return rec, fmt.Errorf("%w: inspect journal directory: %w", ErrRollbackFailed, statErr)
	}
	entries, err := readDir(dir)
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return rec, fmt.Errorf("%w: read journal directory: %w", ErrRollbackFailed, err)
	}
	var failed []error
	for _, ent := range entries {
		if filepath.Ext(ent.Name()) != ".json" {
			continue
		}
		path := filepath.Join(dir, ent.Name())
		j, err := readJournal(path)
		var action Action
		if err == nil {
			action, err = recoverJournal(root, d, path, j)
		}
		if err != nil {
			failed = append(failed, fmt.Errorf("%w: %s: %w", ErrRollbackFailed, ent.Name(), err))
			continue
		}
		rec.Actions = append(rec.Actions, action)
	}
	if len(failed) > 0 {
		return rec, errors.Join(failed...)
	}
	cleaned, err := cleanupOrphans(root, d)
	if err != nil {
		return rec, fmt.Errorf("%w: cleanup: %w", ErrRollbackFailed, err)
	}
	rec.CleanedStaged = cleaned
	return rec, nil
}

func recoverJournal(root string, d dirs, path string, j journal) (Action, error) {
	states, err := classifyAll(root, j.Effects)
	if err != nil {
		return Action{}, err
	}
	if !allFinal(j.Effects, states) {
		if err := restoreFromStates(root, d, j.Effects, states, -1); err != nil {
			return Action{}, err
		}
		if err := cleanupEffectsIn(root, d.staged, j.Effects); err != nil {
			return Action{}, err
		}
		if err := removeIfExists(path); err != nil {
			return Action{}, err
		}
		return Action{ID: j.ID, RolledBack: true}, nil
	}
	if err := cleanupEffectsIn(root, d.staged, j.Effects); err != nil {
		return Action{}, err
	}
	if err := removeIfExists(path); err != nil {
		return Action{}, err
	}
	return Action{ID: j.ID}, nil
}

func allFinal(effects []effect, states []targetState) bool {
	for i, e := range effects {
		if e.Kind == kindPut && states[i] != stateNew {
			return false
		}
		if e.Kind == kindRemove && states[i] != stateAbsent {
			return false
		}
	}
	return true
}

func classifyAll(root string, effects []effect) ([]targetState, error) {
	states := make([]targetState, len(effects))
	for i, e := range effects {
		state, err := classify(root, e)
		if err != nil {
			return nil, fmt.Errorf("effect %d: %w", i, err)
		}
		states[i] = state
	}
	return states, nil
}

// classify 把目标实际内容分成：事务新版本、原版本、明确不存在、外部版本。
// 读不了或算摘要失败返回错误，不能当成“内容不同”。
func classify(root string, e effect) (targetState, error) {
	full := filepath.Join(root, e.Target)
	info, err := os.Lstat(full)
	if errors.Is(err, fs.ErrNotExist) {
		return stateAbsent, nil
	}
	if err != nil {
		return stateAbsent, err
	}
	if !info.Mode().IsRegular() {
		return stateExternal, nil
	}
	data, err := os.ReadFile(full)
	if errors.Is(err, fs.ErrNotExist) {
		return stateAbsent, nil
	}
	if err != nil {
		return stateAbsent, err
	}
	got := Sum(data)
	if e.Kind == kindPut {
		if got == e.Sum {
			return stateNew, nil
		}
		if e.HadOld {
			if e.OldSum == "" {
				return stateAbsent, errMissingOldEvidence
			}
			if got == e.OldSum {
				return stateOld, nil
			}
		}
		return stateExternal, nil
	}
	if e.HadOld {
		if e.OldSum == "" {
			return stateAbsent, errMissingOldEvidence
		}
		if got == e.OldSum {
			return stateOld, nil
		}
	}
	return stateExternal, nil
}

type rollbackOp int

const (
	opNone rollbackOp = iota
	opRestoreOld
	opRemoveNew
	opSkipExternal
)

// planRollback 决定一个效果在给定目标状态下怎么撤销，并在动手前确认所需备份完整可验证。
func planRollback(root string, d dirs, e effect, state targetState, allowExternal bool) (rollbackOp, error) {
	if e.Kind == kindPut {
		if e.HadOld {
			switch state {
			case stateOld:
				return opNone, nil
			case stateNew, stateAbsent:
				if err := verifyBackup(root, d.staged, e); err != nil {
					return opNone, err
				}
				return opRestoreOld, nil
			default:
				return opNone, fmt.Errorf("target %q is an external version; refusing to overwrite it", e.orig)
			}
		}
		switch state {
		case stateAbsent:
			return opNone, nil
		case stateNew:
			return opRemoveNew, nil
		case stateExternal:
			if allowExternal {
				return opSkipExternal, nil
			}
			return opNone, fmt.Errorf("target %q is an external version; refusing to remove it", e.orig)
		default:
			return opNone, fmt.Errorf("target %q is not in a rollback-safe state", e.orig)
		}
	}
	if e.HadOld {
		switch state {
		case stateOld:
			return opNone, nil
		case stateAbsent:
			if err := verifyBackup(root, d.staged, e); err != nil {
				return opNone, err
			}
			return opRestoreOld, nil
		default:
			return opNone, fmt.Errorf("target %q was recreated or replaced externally", e.orig)
		}
	}
	if state == stateAbsent {
		return opNone, nil
	}
	return opNone, fmt.Errorf("target %q should be absent but exists", e.orig)
}

func verifyBackup(root, stagedDir string, e effect) error {
	if !e.HadOld || e.Old == "" || e.OldSum == "" {
		return fmt.Errorf("target %q cannot prove its original version", e.orig)
	}
	path := filepath.Join(root, stagedDir, e.Old)
	info, err := os.Lstat(path)
	if err != nil {
		return fmt.Errorf("backup for %q is missing: %w", e.orig, err)
	}
	if !info.Mode().IsRegular() {
		return fmt.Errorf("backup for %q is not a regular file", e.orig)
	}
	old, err := os.ReadFile(path)
	if err != nil {
		return fmt.Errorf("backup for %q is unreadable: %w", e.orig, err)
	}
	if Sum(old) != e.OldSum {
		return fmt.Errorf("backup for %q does not match the original version", e.orig)
	}
	return nil
}

func restoreEffects(root string, effects []effect, skipExternal int) error {
	return restoreEffectsIn(root, currentDirs, effects, skipExternal)
}

func restoreEffectsIn(root string, d dirs, effects []effect, skipExternal int) error {
	states, err := classifyAll(root, effects)
	if err != nil {
		return err
	}
	return restoreFromStates(root, d, effects, states, skipExternal)
}

func restoreFromStates(root string, d dirs, effects []effect, states []targetState, skipExternal int) error {
	// 先检查整笔事务并核对全部所需备份，再动任何一个目标。
	for i, e := range effects {
		allow := i == skipExternal && e.Kind == kindPut && !e.HadOld && states[i] == stateExternal
		if _, err := planRollback(root, d, e, states[i], allow); err != nil {
			return fmt.Errorf("effect %d: %w", i, err)
		}
	}
	for i := len(effects) - 1; i >= 0; i-- {
		e := effects[i]
		if err := hit("rollback:" + itoa(i)); err != nil {
			return err
		}
		cur, err := classify(root, e)
		if err != nil {
			return fmt.Errorf("effect %d: %w", i, err)
		}
		allow := i == skipExternal && e.Kind == kindPut && !e.HadOld && cur == stateExternal
		op, err := planRollback(root, d, e, cur, allow)
		if err != nil {
			return fmt.Errorf("effect %d: %w", i, err)
		}
		target := filepath.Join(root, e.Target)
		switch op {
		case opNone, opSkipExternal:
			continue
		case opRemoveNew:
			if err := setAsideNew(root, d.staged, e, target); err != nil {
				return fmt.Errorf("effect %d: %w", i, err)
			}
		case opRestoreOld:
			if cur == stateNew {
				if err := setAsideNew(root, d.staged, e, target); err != nil {
					return fmt.Errorf("effect %d: %w", i, err)
				}
			}
			backup := filepath.Join(root, d.staged, e.Old)
			if err := atomic.PlaceNew(backup, target); err != nil {
				return fmt.Errorf("effect %d: cannot restore the original without overwriting: %w", i, err)
			}
		}
	}
	return nil
}

// setAsideNew 把确认属于本事务的新版本挪进暂存（随后清理），而不是直接删除：
// 挪走后若发现内容其实已被外部改过，就原样放回并报告冲突，绝不消灭外部版本。
func setAsideNew(root, stagedDir string, e effect, target string) error {
	staged := filepath.Join(root, stagedDir, e.New)
	if err := removeIfExists(staged); err != nil {
		return err
	}
	if err := os.Rename(target, staged); err != nil {
		return err
	}
	data, err := os.ReadFile(staged)
	if err != nil {
		return err
	}
	if Sum(data) != e.Sum {
		// 检查后到挪走之间变成了外部版本：放回原位，不能丢。
		if backErr := atomic.PlaceNew(staged, target); backErr != nil {
			return fmt.Errorf("external version moved aside to %s and could not be put back: %w", e.New, backErr)
		}
		return fmt.Errorf("target %q changed during rollback", e.orig)
	}
	return nil
}

func cleanupEffects(root string, effects []effect) error {
	return cleanupEffectsIn(root, StagedDir, effects)
}

func cleanupEffectsIn(root, stagedDir string, effects []effect) error {
	staged := filepath.Join(root, stagedDir)
	for _, e := range effects {
		for _, name := range []string{e.Old, e.New} {
			if name == "" {
				continue
			}
			if err := removeIfExists(filepath.Join(staged, name)); err != nil {
				return err
			}
		}
	}
	return nil
}

func cleanupOrphans(root string, d dirs) (int, error) {
	cleaned := 0
	staged := filepath.Join(root, d.staged)
	stagedEntries, err := os.ReadDir(staged)
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return cleaned, err
	}
	for _, ent := range stagedEntries {
		if err := os.RemoveAll(filepath.Join(staged, ent.Name())); err != nil && !errors.Is(err, fs.ErrNotExist) {
			return cleaned, err
		}
		cleaned++
	}
	journal := filepath.Join(root, d.journal)
	journalEntries, err := os.ReadDir(journal)
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return cleaned, err
	}
	for _, ent := range journalEntries {
		if !ent.IsDir() && filepath.Ext(ent.Name()) == ".json" {
			continue
		}
		if err := os.RemoveAll(filepath.Join(journal, ent.Name())); err != nil && !errors.Is(err, fs.ErrNotExist) {
			return cleaned, err
		}
		cleaned++
	}
	return cleaned, nil
}

func removeIfExists(path string) error {
	err := os.Remove(path)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	return err
}
