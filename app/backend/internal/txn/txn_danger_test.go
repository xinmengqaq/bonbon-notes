//go:build danger

package txn

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

// D2 跨文件事务部分生效：子进程在每个失败点被硬杀，重启后 Recover 要么把整件事退回原样，
// 要么把整件事做完，不能停在中间。
// 运行：go test -tags danger ./internal/txn
func TestCommitSurvivesHardKill(t *testing.T) {
	if step := os.Getenv("TXN_CRASH_STEP"); step != "" {
		// 子进程：提交走到指定那一步就死。
		failAt = func(at string) error {
			if at == step {
				os.Exit(3)
			}
			return nil
		}
		_, _, _ = commit(os.Getenv("TXN_ROOT"))
		os.Exit(0)
	}

	// killed 代表一种断电时的磁盘状态，ends 是重启后应有的结局。
	// 移除类效果把旧文件挪走就做完了，所以 old:2 之后就已经是「目标全是最新」。
	for _, k := range []struct{ step, ends string }{
		{"stage:0", "original"}, {"stage:1", "original"}, {"journal", "original"},
		{"old:0", "rolled back"}, {"new:0", "rolled back"},
		{"old:1", "rolled back"}, {"new:1", "rolled back"},
		{"old:2", "forward"}, {"new:2", "forward"},
	} {
		t.Run(k.step, func(t *testing.T) {
			root := makeRoot(t)
			killAt(t, k.step, root)

			// 断电后没有写了一半的文件：每个目标要么完整，要么暂时不在——
			// 旧文件挪走之后、新文件进位之前，目标就是不在的，内容在 .staged 里。
			if got, _ := read(t, root, "notes/a.md"); got != "A" && got != "A2" && got != "" {
				t.Fatalf("a.md = %q: neither the old nor the new file", got)
			}
			if got, _ := read(t, root, "notes/b.md"); got != "B" {
				t.Fatalf("b.md, which is not in the transaction, = %q", got)
			}
			if got, ok := read(t, root, "notes/c.md"); ok && got != "C" {
				t.Fatalf("c.md = %q: neither the old file nor removed", got)
			}
			if got, ok := read(t, root, "notes/d.md"); ok && got != "D" {
				t.Fatalf("d.md = %q: neither absent nor the new file", got)
			}

			rec, err := Recover(root)
			if err != nil {
				t.Fatal(err)
			}
			rolled := rec.RolledBack()
			if k.ends == "forward" {
				for rel, want := range map[string]string{"notes/a.md": "A2", "notes/d.md": "D"} {
					if got, _ := read(t, root, rel); got != want {
						t.Errorf("after Recover %s = %q, want %q", rel, got, want)
					}
				}
				if got, ok := read(t, root, "notes/c.md"); ok {
					t.Errorf("after Recover c.md = %q, want it removed", got)
				}
				if rolled {
					t.Error("rolling forward is not a rollback")
				}
			} else {
				assertOriginal(t, root)
				if want := k.ends == "rolled back"; rolled != want {
					t.Errorf("Recover() rolled = %v, want %v", rolled, want)
				}
			}
			assertEmpty(t, root, StagedDir, JournalDir)
		})
	}
}

func TestRecoverReportsStateItCannotRestore(t *testing.T) {
	root := makeRoot(t)
	killAt(t, "new:0", root) // a.md 已是新内容，旧文件在 .staged

	a := filepath.Join(root, "notes", "a.md")
	if err := os.Remove(a); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(a, "blocker"), 0o755); err != nil {
		t.Fatal(err)
	}
	if _, err := Recover(root); !errors.Is(err, ErrRollbackFailed) {
		t.Fatalf("Recover() err = %v, want ErrRollbackFailed", err)
	}
	if _, err := os.Stat(journalPath(root, journalID(root))); err != nil {
		t.Fatalf("the journal must stay while the state is uncertain: %v", err)
	}
	if ents, _ := os.ReadDir(filepath.Join(root, StagedDir)); len(ents) == 0 {
		t.Fatal(".staged must stay while the state is uncertain")
	}

	if err := os.RemoveAll(a); err != nil {
		t.Fatal(err)
	}
	rec, err := Recover(root)
	if err != nil || !rec.RolledBack() {
		t.Fatalf("Recover() = %+v, %v, want rollback once the way is clear", rec, err)
	}
	assertOriginal(t, root)
}

func killAt(t *testing.T, step, root string) {
	t.Helper()
	cmd := exec.Command(os.Args[0], "-test.run=^TestCommitSurvivesHardKill$")
	cmd.Env = append(os.Environ(), "TXN_CRASH_STEP="+step, "TXN_ROOT="+root)
	cmd.Stderr = os.Stderr
	var exit *exec.ExitError
	if err := cmd.Run(); !errors.As(err, &exit) || exit.ExitCode() != 3 {
		t.Fatalf("child: %v, want the kill at %s (exit 3)", err, step)
	}
}

func journalID(root string) string {
	ents, _ := os.ReadDir(filepath.Join(root, JournalDir))
	return ents[0].Name()[:len(ents[0].Name())-len(".json")]
}
