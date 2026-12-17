package txn

import (
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"testing"
	"time"

	"tangzhi/internal/library"
)

func makeRoot(t *testing.T) string {
	t.Helper()
	root := t.TempDir()
	for _, d := range []string{"notes", "covers", "media", StagedDir, JournalDir} {
		if err := os.MkdirAll(filepath.Join(root, d), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	for name, body := range map[string]string{"notes/a.md": "A", "notes/b.md": "B", "notes/c.md": "C"} {
		if err := os.WriteFile(filepath.Join(root, filepath.FromSlash(name)), []byte(body), 0o666); err != nil {
			t.Fatal(err)
		}
	}
	return root
}

func read(t *testing.T, root, rel string) (string, bool) {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(root, filepath.FromSlash(rel)))
	if errors.Is(err, os.ErrNotExist) {
		return "", false
	}
	if err != nil {
		t.Fatal(err)
	}
	return string(b), true
}

func plan(tx *Tx) {
	tx.Replace("notes/a.md", []byte("A2"), Sum([]byte("A")))
	tx.PutNew("notes/d.md", []byte("D"))
	tx.Remove("notes/c.md", Sum([]byte("C")))
}

func commit(root string) ([]string, map[string]int64, error) {
	tx := Begin(root)
	plan(tx)
	return tx.Commit()
}

func assertOriginal(t *testing.T, root string) {
	t.Helper()
	for rel, want := range map[string]string{"notes/a.md": "A", "notes/b.md": "B", "notes/c.md": "C"} {
		if got, _ := read(t, root, rel); got != want {
			t.Errorf("%s = %q, want %q", rel, got, want)
		}
	}
	if got, ok := read(t, root, "notes/d.md"); ok {
		t.Errorf("notes/d.md = %q, want it absent", got)
	}
	assertEmpty(t, root, StagedDir, JournalDir)
}

func assertEmpty(t *testing.T, root string, dirs ...string) {
	t.Helper()
	for _, d := range dirs {
		if ents, _ := os.ReadDir(filepath.Join(root, d)); len(ents) != 0 {
			t.Errorf("%s is not empty: %v", d, ents)
		}
	}
}

func TestCommitAppliesEveryEffect(t *testing.T) {
	root := makeRoot(t)
	tx := Begin(root)
	plan(tx)
	superseded, _, err := tx.Commit()
	if err != nil {
		t.Fatal(err)
	}
	for rel, want := range map[string]string{"notes/a.md": "A2", "notes/b.md": "B", "notes/d.md": "D"} {
		if got, _ := read(t, root, rel); got != want {
			t.Errorf("%s = %q, want %q", rel, got, want)
		}
	}
	if got, ok := read(t, root, "notes/c.md"); ok {
		t.Errorf("notes/c.md = %q, want it removed", got)
	}
	var olds []string
	for _, p := range superseded {
		b, err := os.ReadFile(p)
		if err != nil {
			t.Fatal(err)
		}
		olds = append(olds, string(b))
	}
	slices.Sort(olds)
	if !slices.Equal(olds, []string{"A", "C"}) {
		t.Errorf("superseded = %q, want [A C]", olds)
	}
	assertEmpty(t, root, JournalDir)
}

// 令牌必须取自暂存版本落位前的 T1；落位后外部把目标改成明确的 T2，返回的仍不能是 T2。
func TestCommitReturnsTheMTimeOfEachStagedVersion(t *testing.T) {
	root := makeRoot(t)
	oldEvents := failAt
	t.Cleanup(func() { failAt = oldEvents })

	want := map[string]int64{}
	modified := false
	failAt = func(step string) error {
		if step != "after-apply" || modified {
			return nil
		}
		modified = true
		for i, rel := range []string{"notes/a.md", "notes/d.md"} {
			full := filepath.Join(root, filepath.FromSlash(rel))
			info, err := os.Stat(full)
			if err != nil {
				t.Fatal(err)
			}
			want[rel] = info.ModTime().UnixMilli()
			// 给外部版本一个和 T1 明确不同的 T2；错误的“提交后再 stat”实现会拿到它。
			t2 := info.ModTime().Add(2 * time.Minute)
			if err := os.WriteFile(full, []byte("外部版本"+strconv.Itoa(i)), 0o666); err != nil {
				t.Fatal(err)
			}
			if err := os.Chtimes(full, t2, t2); err != nil {
				t.Fatal(err)
			}
		}
		return nil
	}

	tx := Begin(root)
	plan(tx)
	_, mtimes, err := tx.Commit()
	if err != nil {
		t.Fatal(err)
	}
	if len(mtimes) != 2 {
		t.Fatalf("mtimes = %v, want one entry per Put", mtimes)
	}
	for rel, t1 := range want {
		if got := mtimes[rel]; got != t1 {
			t.Errorf("mtimes[%q] = %d, want the staged T1 %d (not the later external T2)", rel, got, t1)
		}
		info, err := os.Stat(filepath.Join(root, filepath.FromSlash(rel)))
		if err != nil {
			t.Fatal(err)
		}
		if info.ModTime().UnixMilli() == t1 {
			t.Fatalf("the test did not move %s after placement: t1=%d disk=%d", rel, t1, info.ModTime().UnixMilli())
		}
	}
	if _, ok := mtimes["notes/c.md"]; ok {
		t.Error("a Remove must not report an mtime")
	}
}

func TestCommitEmptyIsNoop(t *testing.T) {
	root := makeRoot(t)
	if old, mtimes, err := Begin(root).Commit(); old != nil || mtimes != nil || err != nil {
		t.Fatalf("Commit() = %q, %v, %v, want nil, nil, nil", old, mtimes, err)
	}
	assertOriginal(t, root)
}

func TestCommitFailureBeforeJournalTouchesNothing(t *testing.T) {
	for _, step := range []string{"stage:0", "stage:1", "journal"} {
		t.Run(step, func(t *testing.T) {
			root := makeRoot(t)
			failAt = func(at string) error {
				if at == step {
					return errors.New("injected")
				}
				return nil
			}
			defer func() { failAt = nil }()

			_, _, err := commit(root)
			if err == nil || errors.Is(err, ErrRolledBack) {
				t.Fatalf("err = %v, want a plain error", err)
			}
			assertOriginal(t, root)
		})
	}
}

func TestCommitFailureAfterJournalRollsBack(t *testing.T) {
	for _, step := range []string{"old:0", "new:0", "old:1", "new:1", "old:2", "new:2"} {
		t.Run(step, func(t *testing.T) {
			root := makeRoot(t)
			failAt = func(at string) error {
				if at == step {
					return errors.New("injected")
				}
				return nil
			}
			defer func() { failAt = nil }()

			if _, _, err := commit(root); !errors.Is(err, ErrRolledBack) {
				t.Fatalf("err = %v, want ErrRolledBack", err)
			}
			assertOriginal(t, root)
		})
	}
}

func TestCommitRejectsTargetOutsideRoot(t *testing.T) {
	root := makeRoot(t)
	tx := Begin(root)
	tx.PutNew("../outside.md", []byte("x"))
	if _, _, err := tx.Commit(); err == nil {
		t.Fatal("Commit() with a target outside the root must fail")
	}
	assertOriginal(t, root)
}

func TestCommitPreconditionRejectsAnExternalTarget(t *testing.T) {
	root := makeRoot(t)
	// 新建目标在查重后已经存在：提交前就拒绝，不暂存、不盖外部文件。
	if err := os.WriteFile(filepath.Join(root, "notes", "d.md"), []byte("外部"), 0o666); err != nil {
		t.Fatal(err)
	}
	_, _, err := commit(root)
	if !errors.Is(err, fs.ErrExist) {
		t.Fatalf("err = %v, want fs.ErrExist", err)
	}
	if got, _ := read(t, root, "notes/d.md"); got != "外部" {
		t.Errorf("external d.md = %q", got)
	}
	if got, _ := read(t, root, "notes/a.md"); got != "A" {
		t.Errorf("a.md = %q, want original", got)
	}
	assertEmpty(t, root, StagedDir, JournalDir)
}

// 暂存完成后、落位前目标被外部创建：无覆盖落位失败，回滚只撤本事务已做的封面等新文件。
func TestCommitNewTargetAppearingBeforePlacementIsPreserved(t *testing.T) {
	root := makeRoot(t)
	oldEvents := failAt
	t.Cleanup(func() { failAt = oldEvents })
	external := filepath.Join(root, "notes", "d.md")
	failAt = func(step string) error {
		if step == "old:1" {
			if err := os.WriteFile(external, []byte("外部同名"), 0o666); err != nil {
				t.Fatal(err)
			}
		}
		return nil
	}

	_, _, err := commit(root)
	if !errors.Is(err, fs.ErrExist) || !errors.Is(err, ErrRolledBack) {
		t.Fatalf("err = %v, want fs.ErrExist after rollback", err)
	}
	if got, _ := read(t, root, "notes/d.md"); got != "外部同名" {
		t.Errorf("external d.md = %q", got)
	}
	for rel, want := range map[string]string{"notes/a.md": "A", "notes/b.md": "B", "notes/c.md": "C"} {
		if got, _ := read(t, root, rel); got != want {
			t.Errorf("%s = %q, want %q", rel, got, want)
		}
	}
	if got, ok := read(t, root, "notes/c.md"); !ok || got != "C" {
		t.Errorf("c.md = %q/%v, want C", got, ok)
	}
	assertEmpty(t, root, StagedDir, JournalDir)
}

func TestCommitRemoveRejectsChangedTarget(t *testing.T) {
	root := makeRoot(t)
	if err := os.WriteFile(filepath.Join(root, "notes", "c.md"), []byte("C 改过"), 0o666); err != nil {
		t.Fatal(err)
	}
	_, _, err := commit(root)
	if !errors.Is(err, ErrTargetChanged) {
		t.Fatalf("err = %v, want ErrTargetChanged", err)
	}
	for rel, want := range map[string]string{"notes/a.md": "A", "notes/b.md": "B", "notes/c.md": "C 改过"} {
		if got, _ := read(t, root, rel); got != want {
			t.Errorf("%s = %q, want %q", rel, got, want)
		}
	}
	if _, ok := read(t, root, "notes/d.md"); ok {
		t.Error("d.md must not be created")
	}
	assertEmpty(t, root, StagedDir, JournalDir)
}

func TestRecoverCleansWhatNoJournalOwns(t *testing.T) {
	root := makeRoot(t)
	for rel, body := range map[string]string{StagedDir + "/abc-new-0": "half", JournalDir + "/abc.json.Xyz.tmp": "["} {
		if err := os.WriteFile(filepath.Join(root, filepath.FromSlash(rel)), []byte(body), 0o666); err != nil {
			t.Fatal(err)
		}
	}
	rec, err := Recover(root)
	if err != nil || rec.RolledBack() || rec.CleanedStaged != 2 {
		t.Fatalf("Recover() = %+v, %v, want cleaned 2 without rollback", rec, err)
	}
	for rel, want := range map[string]string{"notes/a.md": "A", "notes/b.md": "B", "notes/c.md": "C"} {
		if got, _ := read(t, root, rel); got != want {
			t.Errorf("%s = %q, want %q", rel, got, want)
		}
	}
	assertEmpty(t, root, StagedDir, JournalDir)
}

func TestRecoverIgnoresRootWithoutJournal(t *testing.T) {
	rec, err := Recover(t.TempDir())
	if err != nil || rec.Recovered() {
		t.Fatalf("Recover() = %+v, %v, want empty, nil", rec, err)
	}
}

func TestRecoverRejectsUnreadableJournalDirAndKeepsMaterials(t *testing.T) {
	root := makeRoot(t)
	if err := os.RemoveAll(filepath.Join(root, JournalDir)); err != nil {
		t.Fatal(err)
	}
	// .journal 是普通文件：不能当成没有账本，也不能顺手清理 .staged。
	journalFile := filepath.Join(root, JournalDir)
	keepJournal := []byte("not a dir")
	if err := os.WriteFile(journalFile, keepJournal, 0o666); err != nil {
		t.Fatal(err)
	}
	staged := filepath.Join(root, StagedDir, "abc-new-0")
	if err := os.WriteFile(staged, []byte("half"), 0o666); err != nil {
		t.Fatal(err)
	}

	rec, err := Recover(root)
	if !errors.Is(err, ErrRollbackFailed) {
		t.Fatalf("Recover() err = %v, want ErrRollbackFailed", err)
	}
	if rec.Recovered() {
		t.Errorf("Recovery = %+v, want no action recorded", rec)
	}
	if b, err := os.ReadFile(journalFile); err != nil || string(b) != string(keepJournal) {
		t.Errorf(".journal was changed: %q, %v", b, err)
	}
	if b, err := os.ReadFile(staged); err != nil || string(b) != "half" {
		t.Errorf(".staged was cleaned despite unreadable journal dir: %q, %v", b, err)
	}
}

func TestRecoverRejectsBadJournalAndKeepsMaterials(t *testing.T) {
	root := makeRoot(t)
	bad := filepath.Join(root, JournalDir, "bad.json")
	if err := os.WriteFile(bad, []byte("{"), 0o666); err != nil {
		t.Fatal(err)
	}
	orphan := filepath.Join(root, StagedDir, "orphan-new-0")
	if err := os.WriteFile(orphan, []byte("half"), 0o666); err != nil {
		t.Fatal(err)
	}
	if _, err := Recover(root); !errors.Is(err, ErrRollbackFailed) {
		t.Fatalf("Recover() err = %v, want ErrRollbackFailed", err)
	}
	if _, err := os.Stat(bad); err != nil {
		t.Errorf("the unreadable journal was removed: %v", err)
	}
	if _, err := os.Stat(orphan); err != nil {
		t.Errorf("orphan staged files were cleaned while a journal failed: %v", err)
	}
}

func TestRecoverKeepsOldJournalWithoutOriginalEvidence(t *testing.T) {
	root := makeRoot(t)
	// 旧格式账本有 hadOld，却没有 oldSum：无法证明回滚该放回什么，保留材料并停止。
	j := `{"id":"old","effects":[{"kind":"put","target":"notes/a.md","new":"old-new-0","old":"old-old-0","hadOld":true,"sum":"` +
		Sum([]byte("A2")) + `"}]}`
	if err := os.WriteFile(journalPath(root, "old"), []byte(j), 0o666); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, StagedDir, "old-old-0"), []byte("A"), 0o666); err != nil {
		t.Fatal(err)
	}
	if _, err := Recover(root); !errors.Is(err, ErrRollbackFailed) {
		t.Fatalf("Recover() err = %v, want ErrRollbackFailed", err)
	}
	if got, _ := read(t, root, "notes/a.md"); got != "A" {
		t.Errorf("a.md = %q, want untouched", got)
	}
	if _, err := os.Stat(journalPath(root, "old")); err != nil {
		t.Errorf("old journal must stay: %v", err)
	}
	if _, err := os.Stat(filepath.Join(root, StagedDir, "old-old-0")); err != nil {
		t.Errorf("old backup must stay: %v", err)
	}
}

func TestRecoverRefusesJournalThatEscapesRoot(t *testing.T) {
	root := makeRoot(t)
	outside := filepath.Join(filepath.Dir(root), "outside.md")
	if err := os.WriteFile(outside, []byte("keep"), 0o666); err != nil {
		t.Fatal(err)
	}
	j := `{"id":"evil","effects":[{"kind":"put","target":"../outside.md","new":"evil-new-0","hadOld":false,"sum":"` +
		Sum([]byte("pwn")) + `"}]}`
	if err := os.WriteFile(journalPath(root, "evil"), []byte(j), 0o666); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, StagedDir, "evil-new-0"), []byte("pwn"), 0o666); err != nil {
		t.Fatal(err)
	}

	if _, err := Recover(root); !errors.Is(err, ErrRollbackFailed) {
		t.Fatalf("Recover() err = %v, want ErrRollbackFailed", err)
	}
	if b, err := os.ReadFile(outside); err != nil || string(b) != "keep" {
		t.Fatalf("outside.md was changed: %q, %v", b, err)
	}
	if _, err := os.Stat(journalPath(root, "evil")); err != nil {
		t.Fatalf("the journal it refused must stay for someone to look at: %v", err)
	}
}

// crashFixture 构造一个两文件以上事务的磁盘状态；effects 与 staged 文件由用例按场景摆放。
func crashFixture(t *testing.T) (string, journal) {
	t.Helper()
	root := makeRoot(t)
	j := journal{ID: "tx", Effects: []effect{
		{Kind: kindPut, Target: "notes/a.md", New: "tx-new-0", Old: "tx-old-0", HadOld: true,
			Sum: Sum([]byte("A2")), OldSum: Sum([]byte("A"))},
		{Kind: kindPut, Target: "notes/d.md", New: "tx-new-1", HadOld: false, Sum: Sum([]byte("D"))},
		{Kind: kindRemove, Target: "notes/c.md", Old: "tx-old-2", HadOld: true, OldSum: Sum([]byte("C"))},
	}}
	return root, j
}

func writeCrash(t *testing.T, root string, j journal) {
	t.Helper()
	data, err := json.Marshal(j)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(journalPath(root, j.ID), data, 0o666); err != nil {
		t.Fatal(err)
	}
}

func writeStaged(t *testing.T, root, name, body string) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(root, StagedDir, name), []byte(body), 0o666); err != nil {
		t.Fatal(err)
	}
}

func setTarget(t *testing.T, root, rel, body string) {
	t.Helper()
	p := filepath.Join(root, filepath.FromSlash(rel))
	if body == "" {
		if err := os.Remove(p); err != nil && !errors.Is(err, fs.ErrNotExist) {
			t.Fatal(err)
		}
		return
	}
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte(body), 0o666); err != nil {
		t.Fatal(err)
	}
}

func TestRecoverRollsForwardWhenAllTargetsAreFinal(t *testing.T) {
	root, j := crashFixture(t)
	writeCrash(t, root, j)
	setTarget(t, root, "notes/a.md", "A2")
	setTarget(t, root, "notes/d.md", "D")
	setTarget(t, root, "notes/c.md", "")
	writeStaged(t, root, "tx-old-0", "A")
	writeStaged(t, root, "tx-old-2", "C")

	rec, err := Recover(root)
	if err != nil || rec.RolledBack() || len(rec.Actions) != 1 {
		t.Fatalf("Recover() = %+v, %v, want a forward action", rec, err)
	}
	for rel, want := range map[string]string{"notes/a.md": "A2", "notes/d.md": "D", "notes/b.md": "B"} {
		if got, _ := read(t, root, rel); got != want {
			t.Errorf("%s = %q, want %q", rel, got, want)
		}
	}
	if _, ok := read(t, root, "notes/c.md"); ok {
		t.Error("c.md came back on a forward recovery")
	}
	assertEmpty(t, root, StagedDir, JournalDir)
}

func TestRecoverUndoesPartialAndContinuesFromAlreadyRestoredSteps(t *testing.T) {
	for name, setup := range map[string]func(t *testing.T, root string){
		"partial": func(t *testing.T, root string) {
			setTarget(t, root, "notes/a.md", "A2")
			setTarget(t, root, "notes/c.md", "C")
			writeStaged(t, root, "tx-old-0", "A")
			writeStaged(t, root, "tx-new-1", "D")
			writeStaged(t, root, "tx-old-2", "C")
		},
		"old-moved-aside": func(t *testing.T, root string) {
			setTarget(t, root, "notes/a.md", "")
			writeStaged(t, root, "tx-old-0", "A")
			writeStaged(t, root, "tx-new-1", "D")
			writeStaged(t, root, "tx-old-2", "C")
		},
		"already-restored": func(t *testing.T, root string) {
			// a 与 c 已经是原版本（部分步骤已回滚，且备份可缺失），只有 d 没写过。
			setTarget(t, root, "notes/a.md", "A")
			setTarget(t, root, "notes/c.md", "C")
			writeStaged(t, root, "tx-new-1", "D")
		},
	} {
		t.Run(name, func(t *testing.T) {
			root, j := crashFixture(t)
			writeCrash(t, root, j)
			setup(t, root)

			rec, err := Recover(root)
			if err != nil || !rec.RolledBack() {
				t.Fatalf("Recover() = %+v, %v, want rollback", rec, err)
			}
			assertOriginal(t, root)
		})
	}
}

func TestRecoverRefusesExternalVersionAndModifiesNothing(t *testing.T) {
	root, j := crashFixture(t)
	writeCrash(t, root, j)
	// 部分生效后外部把 a 改成自己的版本；其余目标也处于中间状态。
	setTarget(t, root, "notes/a.md", "X")
	setTarget(t, root, "notes/c.md", "C")
	writeStaged(t, root, "tx-old-0", "A")
	writeStaged(t, root, "tx-new-1", "D")
	writeStaged(t, root, "tx-old-2", "C")

	_, err := Recover(root)
	if !errors.Is(err, ErrRollbackFailed) {
		t.Fatalf("Recover() err = %v, want ErrRollbackFailed", err)
	}
	if got, _ := read(t, root, "notes/a.md"); got != "X" {
		t.Errorf("a.md = %q, want external version kept", got)
	}
	if got, _ := read(t, root, "notes/c.md"); got != "C" {
		t.Errorf("c.md = %q, want untouched because precheck failed", got)
	}
	if got, ok := read(t, root, "notes/d.md"); ok || got != "" {
		t.Errorf("d.md = %q/%v, want untouched", got, ok)
	}
	if _, err := os.Stat(journalPath(root, "tx")); err != nil {
		t.Errorf("journal must stay: %v", err)
	}
	if _, err := os.Stat(filepath.Join(root, StagedDir, "tx-old-0")); err != nil {
		t.Errorf("backup must stay: %v", err)
	}
}

func TestRecoverRefusesARecreatedRemovedTarget(t *testing.T) {
	root, j := crashFixture(t)
	writeCrash(t, root, j)
	setTarget(t, root, "notes/a.md", "A2")
	setTarget(t, root, "notes/d.md", "D")
	setTarget(t, root, "notes/c.md", "被重建的外部文件")
	writeStaged(t, root, "tx-old-0", "A")
	writeStaged(t, root, "tx-old-2", "C")

	_, err := Recover(root)
	if !errors.Is(err, ErrRollbackFailed) {
		t.Fatalf("Recover() err = %v, want ErrRollbackFailed", err)
	}
	if got, _ := read(t, root, "notes/c.md"); got != "被重建的外部文件" {
		t.Errorf("c.md = %q, want the external file kept", got)
	}
	if got, _ := read(t, root, "notes/a.md"); got != "A2" {
		t.Errorf("a.md = %q, want untouched", got)
	}
}

func TestRecoverRefusesMissingBackupThatCannotProveRestore(t *testing.T) {
	root, j := crashFixture(t)
	writeCrash(t, root, j)
	setTarget(t, root, "notes/a.md", "") // 旧文件已挪走，目标明确为空
	setTarget(t, root, "notes/c.md", "C")
	// 缺 tx-old-0：无法证明原 A 能恢复。
	writeStaged(t, root, "tx-new-1", "D")
	writeStaged(t, root, "tx-old-2", "C")

	_, err := Recover(root)
	if !errors.Is(err, ErrRollbackFailed) {
		t.Fatalf("Recover() err = %v, want ErrRollbackFailed", err)
	}
	if _, ok := read(t, root, "notes/a.md"); ok {
		t.Error("a.md was guessed back without a verified backup")
	}
	if _, err := os.Stat(journalPath(root, "tx")); err != nil {
		t.Errorf("journal must stay: %v", err)
	}
}

func TestRecoverStopsWhenTargetChangesDuringRollbackAndCanRetry(t *testing.T) {
	root, j := crashFixture(t)
	writeCrash(t, root, j)
	setTarget(t, root, "notes/a.md", "A2")
	setTarget(t, root, "notes/c.md", "C")
	writeStaged(t, root, "tx-old-0", "A")
	writeStaged(t, root, "tx-new-1", "D")
	writeStaged(t, root, "tx-old-2", "C")

	oldEvents := failAt
	t.Cleanup(func() { failAt = oldEvents })
	injected := false
	failAt = func(step string) error {
		if step == "rollback:1" && !injected {
			injected = true
			// 恢复执行到一半时，另一个目标被外部写入。
			if err := os.WriteFile(filepath.Join(root, "notes", "a.md"), []byte("恢复期间外部写入"), 0o666); err != nil {
				t.Fatal(err)
			}
		}
		return nil
	}
	if _, err := Recover(root); !errors.Is(err, ErrRollbackFailed) {
		t.Fatalf("Recover() err = %v, want ErrRollbackFailed", err)
	}
	if got, _ := read(t, root, "notes/c.md"); got != "C" {
		t.Errorf("c.md = %q, want the already-restored evidence kept", got)
	}
	if got, _ := read(t, root, "notes/a.md"); got != "恢复期间外部写入" {
		t.Errorf("a.md = %q, want the external version preserved", got)
	}
	if _, err := os.Stat(journalPath(root, "tx")); err != nil {
		t.Errorf("journal must stay for retry: %v", err)
	}

	// 解除冲突（外部版本被用户撤回到事务新版本）后重试：继续完成，不重复破坏已恢复的 c。
	failAt = nil
	setTarget(t, root, "notes/a.md", "A2")
	rec, err := Recover(root)
	if err != nil || !rec.RolledBack() {
		t.Fatalf("second Recover() = %+v, %v, want rollback", rec, err)
	}
	assertOriginal(t, root)
}

func TestRollbackRefusesForeignTarget(t *testing.T) {
	root := makeRoot(t)
	e := effect{Kind: kindPut, Target: "notes/d.md", New: "tx-new-0", Sum: Sum([]byte("D"))}
	if err := os.WriteFile(filepath.Join(root, "notes", "d.md"), []byte("someone else's"), 0o666); err != nil {
		t.Fatal(err)
	}
	if err := restoreEffects(root, []effect{e}, -1); err == nil {
		t.Fatal("rollback must refuse an external target")
	}
	if got, _ := read(t, root, "notes/d.md"); got != "someone else's" {
		t.Errorf("d.md = %q, want the foreign file untouched", got)
	}
}

func TestPlainName(t *testing.T) {
	for _, ok := range []string{"a-new-0", "abc.json"} {
		if !plainName(ok) {
			t.Errorf("plainName(%q) = false", ok)
		}
	}
	for _, bad := range []string{"", ".", "..", "a/b", `a\b`, "C:x"} {
		if plainName(bad) {
			t.Errorf("plainName(%q) = true", bad)
		}
	}
}

func TestRecoverPropagatesDirectoryReadErrorAndSkipsCleanup(t *testing.T) {
	root := makeRoot(t)
	if err := os.WriteFile(filepath.Join(root, StagedDir, "orphan-new-0"), []byte("half"), 0o666); err != nil {
		t.Fatal(err)
	}
	injected := errors.New("injected readdir failure")
	oldRead := readDir
	t.Cleanup(func() { readDir = oldRead })
	readDir = func(name string) ([]os.DirEntry, error) {
		if name == filepath.Join(root, JournalDir) {
			return nil, injected
		}
		return oldRead(name)
	}
	_, err := Recover(root)
	if !errors.Is(err, ErrRollbackFailed) || !errors.Is(err, injected) {
		t.Fatalf("Recover() err = %v, want ErrRollbackFailed preserving the original cause", err)
	}
	if _, err := os.Stat(filepath.Join(root, StagedDir, "orphan-new-0")); err != nil {
		t.Errorf("orphan staged file was cleaned despite the read failure: %v", err)
	}
}

func TestRecoverDoesNotHideAFailedJournalBehindASuccessfulOne(t *testing.T) {
	root := makeRoot(t)
	// 一份账本已经是最终状态可前滚；另一份损坏读不了。前者可以处理，但整体必须失败并保留材料。
	good := journal{ID: "good", Effects: []effect{
		{Kind: kindPut, Target: "notes/d.md", New: "good-new-0", HadOld: false, Sum: Sum([]byte("D"))},
	}}
	writeCrash(t, root, good)
	setTarget(t, root, "notes/d.md", "D")
	bad := filepath.Join(root, JournalDir, "bad.json")
	if err := os.WriteFile(bad, []byte("{"), 0o666); err != nil {
		t.Fatal(err)
	}
	orphan := filepath.Join(root, StagedDir, "orphan-new-0")
	if err := os.WriteFile(orphan, []byte("half"), 0o666); err != nil {
		t.Fatal(err)
	}
	rec, err := Recover(root)
	if !errors.Is(err, ErrRollbackFailed) {
		t.Fatalf("Recover() err = %v, want ErrRollbackFailed", err)
	}
	if len(rec.Actions) != 1 || rec.Actions[0].ID != "good" || rec.Actions[0].RolledBack {
		t.Errorf("Actions = %+v, want the good journal forwarded and bad preserved", rec.Actions)
	}
	if _, err := os.Stat(bad); err != nil {
		t.Errorf("bad journal was removed: %v", err)
	}
	if _, err := os.Stat(orphan); err != nil {
		t.Errorf("orphan cleanup ran despite a failed journal: %v", err)
	}
}

func TestCommitReplaceRefusesAnExternalTargetAfterTheOldFileWasMoved(t *testing.T) {
	root := makeRoot(t)
	oldHook := failAt
	t.Cleanup(func() { failAt = oldHook })
	injected := false
	failAt = func(step string) error {
		if step == "old:0" && !injected {
			injected = true
			if err := os.WriteFile(filepath.Join(root, "notes", "a.md"), []byte("外部趁机占位"), 0o666); err != nil {
				t.Fatal(err)
			}
		}
		return nil
	}
	tx := Begin(root)
	tx.Replace("notes/a.md", []byte("A2"), Sum([]byte("A")))
	_, _, err := tx.Commit()
	if !errors.Is(err, ErrRollbackFailed) {
		t.Fatalf("Commit() err = %v, want ErrRollbackFailed preserving the external file", err)
	}
	if got, _ := read(t, root, "notes/a.md"); got != "外部趁机占位" {
		t.Errorf("a.md = %q, want the external file kept", got)
	}
	if got, _ := read(t, root, "notes/b.md"); got != "B" {
		t.Errorf("b.md = %q, want untouched", got)
	}
	// 旧备份和账本都还在，下一次恢复不能丢原文件。
	if ents, _ := os.ReadDir(filepath.Join(root, StagedDir)); len(ents) == 0 {
		t.Error(".staged backup was cleaned during a failed rollback")
	}
	if ents, _ := os.ReadDir(filepath.Join(root, JournalDir)); len(ents) == 0 {
		t.Error("journal was removed during a failed rollback")
	}
}

func TestCommitPutNewCoverCollisionLeavesExternalAndUndoesEarlierEffect(t *testing.T) {
	root := makeRoot(t)
	oldHook := failAt
	t.Cleanup(func() { failAt = oldHook })
	injected := false
	failAt = func(step string) error {
		if step == "old:0" && !injected {
			injected = true
			// 外部抢先占了封面目标；同事务后面的 md 还没落位。
			if err := os.WriteFile(filepath.Join(root, "covers", "new-cover.png"), []byte("外部封面"), 0o666); err != nil {
				t.Fatal(err)
			}
		}
		return nil
	}
	tx := Begin(root)
	tx.PutNew("covers/new-cover.png", []byte("我们的封面"))
	tx.PutNew("notes/new.md", []byte("我们的笔记"))
	_, _, err := tx.Commit()
	if !errors.Is(err, fs.ErrExist) || !errors.Is(err, ErrRolledBack) {
		t.Fatalf("Commit() err = %v, want fs.ErrExist after clean rollback", err)
	}
	if got, _ := read(t, root, "covers/new-cover.png"); got != "外部封面" {
		t.Errorf("external cover = %q, want it untouched", got)
	}
	if got, ok := read(t, root, "notes/new.md"); ok {
		t.Errorf("new.md = %q, want no new path published on failure", got)
	}
	assertEmpty(t, root, StagedDir, JournalDir)
}

// 暂存完成后、落位前外部改写替换目标：不能把外部版本当旧备份顶掉，保留外部内容并停下。
func TestCommitReplaceRejectsTargetChangedDuringStaging(t *testing.T) {
	root := makeRoot(t)
	oldHook := failAt
	t.Cleanup(func() { failAt = oldHook })
	injected := false
	failAt = func(step string) error {
		if step == "stage:0" && !injected {
			injected = true
			if err := os.WriteFile(filepath.Join(root, "notes", "a.md"), []byte("外部新版本"), 0o666); err != nil {
				t.Fatal(err)
			}
		}
		return nil
	}
	tx := Begin(root)
	tx.Replace("notes/a.md", []byte("A2"), Sum([]byte("A")))
	_, _, err := tx.Commit()
	if !errors.Is(err, ErrRollbackFailed) || !errors.Is(err, ErrTargetChanged) {
		t.Fatalf("Commit() err = %v, want RollbackFailed preserving ErrTargetChanged", err)
	}
	if got, _ := read(t, root, "notes/a.md"); got != "外部新版本" {
		t.Errorf("a.md = %q, want the external version kept", got)
	}
	for rel, want := range map[string]string{"notes/b.md": "B", "notes/c.md": "C"} {
		if got, _ := read(t, root, rel); got != want {
			t.Errorf("%s = %q, want %q", rel, got, want)
		}
	}
	if _, err := os.Stat(journalPath(root, tx.id)); err != nil {
		t.Errorf("journal must stay for the uncertain state: %v", err)
	}
}

// 暂存后外部改写待移除目标：同样按目标已变停下，外部文件保持原样。
func TestCommitRemoveRejectsTargetChangedDuringStaging(t *testing.T) {
	root := makeRoot(t)
	oldHook := failAt
	t.Cleanup(func() { failAt = oldHook })
	injected := false
	failAt = func(step string) error {
		if step == "journal" && !injected {
			injected = true
			if err := os.WriteFile(filepath.Join(root, "notes", "c.md"), []byte("外部重建"), 0o666); err != nil {
				t.Fatal(err)
			}
		}
		return nil
	}
	tx := Begin(root)
	tx.Remove("notes/c.md", Sum([]byte("C")))
	_, _, err := tx.Commit()
	if !errors.Is(err, ErrRollbackFailed) || !errors.Is(err, ErrTargetChanged) {
		t.Fatalf("Commit() err = %v, want RollbackFailed preserving ErrTargetChanged", err)
	}
	if got, _ := read(t, root, "notes/c.md"); got != "外部重建" {
		t.Errorf("c.md = %q, want the external version kept", got)
	}
	if _, err := os.Stat(journalPath(root, tx.id)); err != nil {
		t.Errorf("journal must stay for the uncertain state: %v", err)
	}
}

// 升级后启动只把 0.1.0 的 .staged/.journal 当旧账本恢复，不碰新布局的目录。
func TestRecoverLegacyReadsOnlyOldDirs(t *testing.T) {
	root := t.TempDir()
	for _, d := range []string{"notes", library.LegacyStagedDir, library.LegacyJournalDir} {
		if err := os.MkdirAll(filepath.Join(root, d), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(root, library.LegacyStagedDir, "tx-old-0"), []byte("A"), 0o666); err != nil {
		t.Fatal(err)
	}
	j := journal{ID: "tx", Effects: []effect{
		{Kind: kindPut, Target: "notes/a.md", New: "tx-new-0", Old: "tx-old-0", HadOld: true,
			Sum: Sum([]byte("A2")), OldSum: Sum([]byte("A"))},
	}}
	data, err := json.Marshal(j)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, library.LegacyJournalDir, "tx.json"), data, 0o666); err != nil {
		t.Fatal(err)
	}

	rec, err := RecoverLegacy(root)
	if err != nil || !rec.RolledBack() {
		t.Fatalf("RecoverLegacy() = %+v, %v, want rollback", rec, err)
	}
	if got, _ := read(t, root, "notes/a.md"); got != "A" {
		t.Errorf("a.md = %q, want A", got)
	}
	for _, d := range []string{library.LegacyStagedDir, library.LegacyJournalDir} {
		if ents, _ := os.ReadDir(filepath.Join(root, d)); len(ents) != 0 {
			t.Errorf("%s is not empty after legacy recovery: %v", d, ents)
		}
	}
}
