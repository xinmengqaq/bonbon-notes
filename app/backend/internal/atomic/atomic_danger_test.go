//go:build danger

package atomic

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

// D1 单文件写撕裂：子进程在每个失败点被硬杀（os.Exit 不跑 defer，等价于断电），
// 目标要么是完整的旧内容，要么是完整的新内容；留下的临时文件由 Sweep 清掉。
// 运行：go test -tags danger ./internal/atomic
func TestWriteSurvivesHardKill(t *testing.T) {
	if step := os.Getenv("ATOMIC_CRASH_STEP"); step != "" {
		// 子进程：写到指定那一步就死。
		failAt = func(at string) error {
			if at == step {
				os.Exit(3)
			}
			return nil
		}
		_ = Write(os.Getenv("ATOMIC_CRASH_FILE"), []byte("new"))
		os.Exit(0)
	}

	for _, step := range []string{"before", "write", "fsync", "rename"} {
		t.Run(step, func(t *testing.T) {
			dir := t.TempDir()
			path := filepath.Join(dir, "a.md")
			if err := Write(path, []byte("old")); err != nil {
				t.Fatal(err)
			}

			cmd := exec.Command(os.Args[0], "-test.run=^TestWriteSurvivesHardKill$")
			cmd.Env = append(os.Environ(), "ATOMIC_CRASH_STEP="+step, "ATOMIC_CRASH_FILE="+path)
			cmd.Stderr = os.Stderr
			// 子进程走到失败点就是 exit 3；别的退出码说明测试本身没跑对。
			var exit *exec.ExitError
			if err := cmd.Run(); !errors.As(err, &exit) || exit.ExitCode() != 3 {
				t.Fatalf("child: %v, want the kill at %s (exit 3)", err, step)
			}

			got, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			whole := string(got) == "old" || string(got) == "new"
			if !whole {
				t.Fatalf("after a kill at %s the file is torn: %q", step, got)
			}

			Sweep(dir)
			ents, _ := os.ReadDir(dir)
			if len(ents) != 1 || ents[0].Name() != "a.md" {
				t.Fatalf("after a kill at %s and Sweep: %v, want only a.md", step, ents)
			}
			if after, _ := os.ReadFile(path); string(after) != string(got) {
				t.Fatalf("Sweep changed the target: %q -> %q", got, after)
			}
		})
	}
}
