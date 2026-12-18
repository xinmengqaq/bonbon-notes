package library

import (
	"errors"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"testing"
)

func write(t *testing.T, root, rel string) {
	t.Helper()
	p := filepath.Join(root, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte("x"), 0o666); err != nil {
		t.Fatal(err)
	}
}

func TestScanFindsEveryMarkdownFileButOurs(t *testing.T) {
	root := t.TempDir()
	for _, rel := range []string{
		"notes/a.md", "b.md", "旧事/子/三月.md", "notes/Note.MD",
		".bonbon-notes/covers/封面.md", ".bonbon-notes/media/图.md",
		".bonbon-notes/journal/x.md", ".bonbon-notes/staged/y.md",
		"covers/封面.md", "media/图.md", ".journal/x.md", ".staged/y.md",
		".日记/今天.md", ".obsidian/meta.md", "notes/.隐藏/子/深.md",
		"notes/readme.txt",
	} {
		write(t, root, rel)
	}

	got, err := Scan(root)
	if err != nil {
		t.Fatal(err)
	}
	want := []string{
		".obsidian/meta.md", ".日记/今天.md", "b.md", "notes/.隐藏/子/深.md",
		"notes/Note.MD", "notes/a.md", "旧事/子/三月.md",
	}
	sort.Strings(got)
	sort.Strings(want)
	if !slices.Equal(got, want) {
		t.Errorf("Scan() = %v, want %v", got, want)
	}
}

func TestScanExcludesOnlyRootLevelAppDirectories(t *testing.T) {
	root := t.TempDir()
	for _, rel := range []string{
		"media/旧附件.md",
		".bonbon-notes/media/内部.md",
		"archive/media/笔记.md",
		"notes/covers/说明.md",
		"archive/.bonbon-notes/内部.md",
		"notes/.staged/草稿.md",
	} {
		write(t, root, rel)
	}
	got, err := Scan(root)
	if err != nil {
		t.Fatal(err)
	}
	want := []string{
		"archive/.bonbon-notes/内部.md",
		"archive/media/笔记.md",
		"notes/.staged/草稿.md",
		"notes/covers/说明.md",
	}
	sort.Strings(got)
	sort.Strings(want)
	if !slices.Equal(got, want) {
		t.Errorf("Scan() = %v, want %v", got, want)
	}
}

func TestScanReportsAnUnavailableRoot(t *testing.T) {
	if _, err := Scan(filepath.Join(t.TempDir(), "没插上的盘")); !errors.Is(err, ErrUnavailable) {
		t.Errorf("Scan(missing root) err = %v, want ErrUnavailable", err)
	}

	file := filepath.Join(t.TempDir(), "x")
	if err := os.WriteFile(file, nil, 0o666); err != nil {
		t.Fatal(err)
	}
	if _, err := Scan(file); !errors.Is(err, ErrUnavailable) {
		t.Errorf("Scan(a file) err = %v, want ErrUnavailable", err)
	}
}

func TestScanOfAnEmptyRootIsEmpty(t *testing.T) {
	got, err := Scan(t.TempDir())
	if err != nil || len(got) != 0 {
		t.Errorf("Scan(empty) = %v, %v", got, err)
	}
}

func TestTakenInCountsFilesAndDirectories(t *testing.T) {
	root := t.TempDir()
	write(t, root, "notes/待办.md")
	if err := os.MkdirAll(filepath.Join(root, "notes", "相册.md"), 0o755); err != nil {
		t.Fatal(err)
	}

	taken, err := TakenIn(root, "notes")
	if err != nil {
		t.Fatal(err)
	}
	// 目录也算占用：同名文件不能落在它旁边。
	for _, candidate := range []string{"notes/待办.md", "notes/相册.md"} {
		if !taken(candidate) {
			t.Errorf("%q is not taken", candidate)
		}
	}
	if !taken("notes/待办.MD") {
		t.Error("a case-only difference must count as the same name")
	}
	for _, candidate := range []string{"notes/新的.md", "notes/待办 (2).md"} {
		if taken(candidate) {
			t.Errorf("%q is taken", candidate)
		}
	}
}

func TestTakenInOfAnEmptyDirTakesNothing(t *testing.T) {
	root := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, "notes"), 0o755); err != nil {
		t.Fatal(err)
	}
	taken, err := TakenIn(root, "notes")
	if err != nil {
		t.Fatal(err)
	}
	if taken("notes/待办.md") {
		t.Error("an empty directory reported a name as taken")
	}
}

func TestTakenInReportsAnUnreadableDir(t *testing.T) {
	if _, err := TakenIn(t.TempDir(), "没有这个目录"); err == nil {
		t.Error("a missing directory did not fail; it must not look empty")
	}
}
