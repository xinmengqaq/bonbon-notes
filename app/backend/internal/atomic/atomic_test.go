package atomic

import (
	"crypto/rand"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestWriteCreatesAndReplaces(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "a.md")
	for _, want := range []string{"one", "two"} {
		if err := Write(path, []byte(want)); err != nil {
			t.Fatal(err)
		}
		got, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		if string(got) != want {
			t.Errorf("content = %q, want %q", got, want)
		}
	}
	if ents, _ := os.ReadDir(dir); len(ents) != 1 {
		t.Errorf("temporary file left behind: %v", ents)
	}
}

func TestWriteFailureKeepsAWholeFile(t *testing.T) {
	for _, step := range []string{"before", "write", "fsync", "place", "rename"} {
		t.Run(step, func(t *testing.T) {
			dir := t.TempDir()
			path := filepath.Join(dir, "a.md")
			if err := Write(path, []byte("old")); err != nil {
				t.Fatal(err)
			}
			failAt = func(at string) error {
				if at == step {
					return errors.New("injected")
				}
				return nil
			}
			defer func() { failAt = nil }()

			err := Write(path, []byte("new"))
			var e *Error
			if !errors.As(err, &e) || e.Path != path {
				t.Fatalf("err = %v, want *Error for %s", err, path)
			}
			want := "old"
			if step == "rename" {
				want = "new" // rename 已经完成才报错：新文件完整在位
			}
			got, _ := os.ReadFile(path)
			if string(got) != want {
				t.Errorf("content = %q, want %q", got, want)
			}
			if ents, _ := os.ReadDir(dir); len(ents) != 1 {
				t.Errorf("temporary file left behind: %v", ents)
			}
		})
	}
}

func TestWriteIfStopsBeforeRenameWhenTheCheckFails(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "a.md")
	if err := Write(path, []byte("old")); err != nil {
		t.Fatal(err)
	}
	blocked := errors.New("blocked")

	mtime, err := WriteIf(path, []byte("new"), func() error { return blocked })
	if !errors.Is(err, blocked) {
		t.Errorf("WriteIf() error = %v, want %v", err, blocked)
	}
	if mtime != 0 {
		t.Errorf("mtime = %d, want 0 when nothing was replaced", mtime)
	}
	if got, _ := os.ReadFile(path); string(got) != "old" {
		t.Errorf("content = %q, want the original", got)
	}
	if ents, _ := os.ReadDir(dir); len(ents) != 1 {
		t.Errorf("temporary file left behind: %v", ents)
	}
}

// 令牌取的是临时文件落位之前的 T1；落位后外部把目标改成明确的 T2，返回值仍必须是 T1。
func TestWriteIfReturnsTheMTimeBeforePlacement(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "a.md")
	if err := Write(path, []byte("old")); err != nil {
		t.Fatal(err)
	}

	oldHook := failAt
	t.Cleanup(func() { failAt = oldHook })
	var t1 int64
	var t2 int64
	failAt = func(step string) error {
		if step != "rename" {
			return nil
		}
		info, err := os.Stat(path)
		if err != nil {
			t.Fatal(err)
		}
		t1 = info.ModTime().UnixMilli()
		t2 = info.ModTime().Add(2 * time.Minute).UnixMilli()
		if err := os.WriteFile(path, []byte("external"), 0o666); err != nil {
			t.Fatal(err)
		}
		at := time.UnixMilli(t2)
		if err := os.Chtimes(path, at, at); err != nil {
			t.Fatal(err)
		}
		return nil
	}

	mtime, err := WriteIf(path, []byte("new"), nil)
	if err != nil {
		t.Fatal(err)
	}
	if mtime != t1 {
		t.Errorf("mtime = %d, want the staged T1 %d (not the later disk value)", mtime, t1)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if info.ModTime().UnixMilli() != t2 {
		t.Errorf("test precondition: disk mtime = %d, want external T2 %d", info.ModTime().UnixMilli(), t2)
	}
}

func TestWriteNewRefusesToOverwriteAndCleansTheTempFile(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "a.md")
	if err := Write(path, []byte("existing")); err != nil {
		t.Fatal(err)
	}

	if _, err := WriteNew(path, []byte("new")); !errors.Is(err, fs.ErrExist) {
		t.Fatalf("WriteNew() err = %v, want fs.ErrExist", err)
	}
	got, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != "existing" {
		t.Errorf("existing content = %q, want it untouched", got)
	}
	if ents, _ := os.ReadDir(dir); len(ents) != 1 || ents[0].Name() != "a.md" {
		t.Errorf("temporary file left behind: %v", ents)
	}
}

// 写前检查通过后、真正落位前外部创建同名文件：WriteNew 必须失败，外部文件完整，临时文件清理。
func TestWriteNewProtectsAFileThatAppearsBeforePlacement(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "a.md")
	oldHook := failAt
	t.Cleanup(func() { failAt = oldHook })
	failAt = func(step string) error {
		if step == "place" {
			if err := os.WriteFile(path, []byte("external"), 0o666); err != nil {
				t.Fatal(err)
			}
		}
		return nil
	}

	if _, err := WriteNew(path, []byte("new")); !errors.Is(err, fs.ErrExist) {
		t.Fatalf("WriteNew() err = %v, want fs.ErrExist", err)
	}
	got, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != "external" {
		t.Errorf("external file = %q, want it untouched", got)
	}
	if ents, _ := os.ReadDir(dir); len(ents) != 1 || ents[0].Name() != "a.md" {
		t.Errorf("temporary file left behind: %v", ents)
	}
}

func TestPlaceNewMovesWithoutOverwriting(t *testing.T) {
	dir := t.TempDir()
	src := filepath.Join(dir, "src.tmp")
	dst := filepath.Join(dir, "dst.md")
	if err := os.WriteFile(src, []byte("new"), 0o666); err != nil {
		t.Fatal(err)
	}
	if err := PlaceNew(src, dst); err != nil {
		t.Fatalf("PlaceNew() = %v", err)
	}
	if got, err := os.ReadFile(dst); err != nil || string(got) != "new" {
		t.Errorf("dst = %q, %v; want new", got, err)
	}
	if _, err := os.Stat(src); !errors.Is(err, fs.ErrNotExist) {
		t.Errorf("src still exists after placement: %v", err)
	}
}

func TestPlaceNewKeepsExistingTargetAndSource(t *testing.T) {
	dir := t.TempDir()
	src := filepath.Join(dir, "src.tmp")
	dst := filepath.Join(dir, "dst.md")
	if err := os.WriteFile(src, []byte("new"), 0o666); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(dst, []byte("existing"), 0o666); err != nil {
		t.Fatal(err)
	}
	err := PlaceNew(src, dst)
	if !errors.Is(err, fs.ErrExist) {
		t.Fatalf("PlaceNew() err = %v, want fs.ErrExist", err)
	}
	var linkErr *os.LinkError
	if !errors.As(err, &linkErr) {
		t.Errorf("PlaceNew() err = %T, want *os.LinkError preserving the underlying error", err)
	}
	if got, _ := os.ReadFile(dst); string(got) != "existing" {
		t.Errorf("existing dst = %q, want it untouched", got)
	}
	if got, _ := os.ReadFile(src); string(got) != "new" {
		t.Errorf("src = %q, want it kept when placement failed", got)
	}
}

func TestSweepRemovesOnlyOwnTemporaryFiles(t *testing.T) {
	dir := t.TempDir()
	// 用户自己的文件，哪怕叫 .tmp 也不能碰。
	keep := []string{"a.md", "a.md.123.tmp", "a.md.123.tmp.md", "报告.2024.tmp", "b.tmp", "c.txt"}
	for _, name := range keep {
		if err := os.WriteFile(filepath.Join(dir, name), nil, 0o666); err != nil {
			t.Fatal(err)
		}
	}
	if err := Write(filepath.Join(dir, "a.md"), []byte("x")); err != nil {
		t.Fatal(err)
	}
	// 模拟进程在写临时文件时被杀：临时文件留下，目标还是旧的。
	tmp := filepath.Join(dir, "a.md."+rand.Text()+".tmp")
	if err := os.WriteFile(tmp, []byte("half"), 0o666); err != nil {
		t.Fatal(err)
	}

	Sweep(dir)

	got, _ := os.ReadDir(dir)
	if len(got) != len(keep) {
		names := make([]string, len(got))
		for i, e := range got {
			names[i] = e.Name()
		}
		t.Errorf("after Sweep: %v, want exactly %v", names, keep)
	}
}
