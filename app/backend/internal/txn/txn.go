// Package txn 让几个文件的改动一起生效：一方法一事务，失败可回滚，启动时 Recover 收尾。
package txn

import (
	"crypto/rand"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"

	"tangzhi/internal/atomic"
)

// ErrRolledBack：提交失败，已回滚，磁盘还是事务前的样子。
var ErrRolledBack = errors.New("txn: commit failed, effects rolled back")

// ErrRollbackFailed：回滚也失败，磁盘状态不确定。
var ErrRollbackFailed = errors.New("txn: rollback failed, state uncertain")

// ErrTargetChanged：替换或移除的目标已经不是调用方核验的原版本。
var ErrTargetChanged = errors.New("txn: target changed since it was verified")

// failAt 只给 danger 与同步点测试注入；正常构建里是 nil。
var failAt func(step string) error

func hit(step string) error {
	if failAt != nil {
		return failAt(step)
	}
	return nil
}

type Tx struct {
	root    string
	id      string
	effects []effect
}

// Begin 要求 root 里已有 .bonbon-notes/staged 与 .bonbon-notes/journal（boot 建）。
func Begin(root string) *Tx {
	return &Tx{root: root, id: strings.ToLower(rand.Text()[:13])}
}

// PutNew 要求目标在落位时仍不存在；目标后来被别人占了就失败，绝不覆盖。
func (t *Tx) PutNew(target string, data []byte) {
	t.effects = append(t.effects, effect{Kind: kindPut, Target: target, data: data, pre: preNew})
}

// Replace 要求目标仍是 oldSum 那份内容：替换前核对，落位时目标先挪走再以无覆盖方式放入新内容。
func (t *Tx) Replace(target string, data []byte, oldSum string) {
	t.effects = append(t.effects, effect{Kind: kindPut, Target: target, data: data, OldSum: oldSum, pre: preReplace})
}

// Remove 要求目标仍是 oldSum 那份内容；调用方先核验再用它表达移除前提。
func (t *Tx) Remove(target string, oldSum string) {
	t.effects = append(t.effects, effect{Kind: kindRemove, Target: target, OldSum: oldSum, pre: preRemove})
}

// Commit 返回被顶替或移除的旧文件（staged 目录里的绝对路径），以及每个 Put 目标在落位前的 mtime，
// 由调用方处置。mtimes 的 key 是 Put 时的原样相对路径（斜杠形式）；mtime 不能提交后再 stat，
// 那会把别的程序刚写进来的时间当成我们的令牌（见 SaveBody 的 baseMtime）。
// 失败时的错误见 ErrRolledBack / ErrRollbackFailed / fs.ErrExist / ErrTargetChanged。
func (t *Tx) Commit() (superseded []string, mtimes map[string]int64, err error) {
	if len(t.effects) == 0 {
		return nil, nil, nil
	}
	seenTargets := make(map[string]bool, len(t.effects))
	for i := range t.effects {
		e := &t.effects[i]
		if !filepath.IsLocal(e.Target) || e.Target == "." {
			return nil, nil, fmt.Errorf("txn: target %q is not a file inside the root", e.Target)
		}
		if seenTargets[e.Target] {
			return nil, nil, fmt.Errorf("txn: target %q appears more than once", e.Target)
		}
		seenTargets[e.Target] = true
		e.orig = e.Target
		e.Target = filepath.FromSlash(e.Target)
		e.Old = fmt.Sprintf("%s-old-%d", t.id, i)
		if e.Kind == kindPut {
			e.New = fmt.Sprintf("%s-new-%d", t.id, i)
			e.Sum = Sum(e.data)
		}
		if err := t.checkPrecondition(e); err != nil {
			return nil, nil, err
		}
	}

	staged := filepath.Join(t.root, StagedDir)
	for i := range t.effects {
		e := &t.effects[i]
		if e.Kind != kindPut {
			continue
		}
		if err := hit("stage:" + itoa(i)); err != nil {
			t.dropStaged()
			return nil, nil, err
		}
		// mtime 取暂存文件落位前的那一刻，由 WriteNew 返回。
		mtime, err := atomic.WriteNew(filepath.Join(staged, e.New), e.data)
		if err != nil {
			t.dropStaged()
			return nil, nil, err
		}
		e.mtime = mtime
	}

	if err := hit("journal"); err != nil {
		t.dropStaged()
		return nil, nil, err
	}
	if err := writeJournal(t.root, &journal{ID: t.id, Effects: t.effects}); err != nil {
		t.dropStaged()
		return nil, nil, err
	}

	for i := range t.effects {
		if err := t.apply(staged, i); err != nil {
			return nil, nil, t.undo(err, i)
		}
	}
	if err := hit("after-apply"); err != nil {
		return nil, nil, t.undo(err, -1)
	}
	if err := os.Remove(journalPath(t.root, t.id)); err != nil {
		return nil, nil, t.undo(err, -1)
	}

	for _, e := range t.effects {
		if e.HadOld {
			superseded = append(superseded, filepath.Join(staged, e.Old))
		}
		if e.Kind == kindPut {
			if mtimes == nil {
				mtimes = make(map[string]int64, len(t.effects))
			}
			mtimes[e.orig] = e.mtime
		}
	}
	return superseded, mtimes, nil
}

// checkPrecondition 在暂存前核验每个目标的实际状态与调用方表达的前提一致。
func (t *Tx) checkPrecondition(e *effect) error {
	full := filepath.Join(t.root, e.Target)
	info, statErr := os.Lstat(full)
	switch e.pre {
	case preNew:
		if statErr == nil {
			return fmt.Errorf("%w: target %q already exists", fs.ErrExist, e.orig)
		}
		if !errors.Is(statErr, fs.ErrNotExist) {
			return statErr
		}
		e.HadOld = false
		return nil
	case preReplace, preRemove:
		if statErr != nil {
			return fmt.Errorf("%w: cannot verify %q: %w", ErrTargetChanged, e.orig, statErr)
		}
		if !info.Mode().IsRegular() {
			return fmt.Errorf("%w: target %q is not a regular file", ErrTargetChanged, e.orig)
		}
		old, err := os.ReadFile(full)
		if err != nil {
			return fmt.Errorf("%w: cannot read %q: %w", ErrTargetChanged, e.orig, err)
		}
		actual := Sum(old)
		if e.OldSum == "" || actual != e.OldSum {
			return fmt.Errorf("%w: %q no longer matches the verified original", ErrTargetChanged, e.orig)
		}
		e.HadOld = true
		e.OldSum = actual
		return nil
	default:
		return fmt.Errorf("txn: target %q has no precondition", e.orig)
	}
}

func itoa(i int) string {
	if i == 0 {
		return "0"
	}
	var b [20]byte
	p := len(b)
	for i > 0 {
		p--
		b[p] = byte('0' + i%10)
		i /= 10
	}
	return string(b[p:])
}

func (t *Tx) apply(staged string, i int) error {
	e := &t.effects[i]
	target := filepath.Join(t.root, e.Target)
	if e.HadOld {
		oldPath := filepath.Join(staged, e.Old)
		if err := os.Rename(target, oldPath); err != nil {
			return err
		}
		// 落位前核对挪走的内容仍是调用方核验的原版本：初始检查到这一步之间被外部改过时，
		// 不能把外部版本当旧备份顶掉。放回原位保留外部内容，让 undo 按外部版本停下。
		if err := verifyMovedOld(oldPath, e); err != nil {
			if rerr := atomic.PlaceNew(oldPath, target); rerr != nil {
				return fmt.Errorf("%w: cannot put the changed file back: %w", err, rerr)
			}
			return err
		}
	}
	if err := hit("old:" + itoa(i)); err != nil {
		return err
	}
	if e.Kind == kindPut {
		if err := atomic.PlaceNew(filepath.Join(staged, e.New), target); err != nil {
			return err
		}
	}
	return hit("new:" + itoa(i))
}

// verifyMovedOld 证明刚挪进暂存的旧文件仍是事务开始时那份原版本；
// 读不了与摘要不符都按目标已变处理，不能把外部版本交给清理。
func verifyMovedOld(path string, e *effect) error {
	info, err := os.Lstat(path)
	if err != nil {
		return fmt.Errorf("%w: cannot inspect %q: %w", ErrTargetChanged, e.orig, err)
	}
	if !info.Mode().IsRegular() {
		return fmt.Errorf("%w: %q is no longer a regular file", ErrTargetChanged, e.orig)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return fmt.Errorf("%w: cannot read %q: %w", ErrTargetChanged, e.orig, err)
	}
	if Sum(data) != e.OldSum {
		return fmt.Errorf("%w: %q changed before placement", ErrTargetChanged, e.orig)
	}
	return nil
}

// undo 失败后立即回滚：只撤销本事务已产生的效果，并保护失败点出现的外部同名文件。
func (t *Tx) undo(cause error, failedIndex int) error {
	skipExternal := -1
	if failedIndex >= 0 {
		e := t.effects[failedIndex]
		// 新建目标在落位时发现被别人占了：那个文件不是本事务的，回滚跳过它，
		// 让调用方按同名冲突重试；其它效果仍要完整撤销。
		if e.Kind == kindPut && !e.HadOld && errors.Is(cause, fs.ErrExist) {
			skipExternal = failedIndex
		}
	}
	effects := t.effects
	if err := restoreEffects(t.root, effects, skipExternal); err != nil {
		return fmt.Errorf("%w while undoing (%w): %w", ErrRollbackFailed, cause, err)
	}
	if err := cleanupEffects(t.root, effects); err != nil {
		return fmt.Errorf("%w while cleaning up after rollback (%w): %w", ErrRollbackFailed, cause, err)
	}
	if err := os.Remove(journalPath(t.root, t.id)); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return fmt.Errorf("%w while removing the journal (%w): %w", ErrRollbackFailed, cause, err)
	}
	return fmt.Errorf("%w: %w", ErrRolledBack, cause)
}

func (t *Tx) dropStaged() {
	entries, _ := os.ReadDir(filepath.Join(t.root, StagedDir))
	for _, ent := range entries {
		if strings.HasPrefix(ent.Name(), t.id+"-") {
			os.Remove(filepath.Join(t.root, StagedDir, ent.Name()))
		}
	}
}
