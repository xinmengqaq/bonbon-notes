package library

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"testing"
)

func mkdirAll(t *testing.T, root string, rels ...string) {
	t.Helper()
	for _, rel := range rels {
		if err := os.MkdirAll(filepath.Join(root, filepath.FromSlash(rel)), 0o755); err != nil {
			t.Fatal(err)
		}
	}
}

func TestDirsListsEveryUserFolderButRootLevelAppDirs(t *testing.T) {
	root := t.TempDir()
	mkdirAll(t, root,
		"工作", "工作/会议", "学习", "空文件夹",
		".bonbon-notes/covers", ".bonbon-notes/media/2026", "covers", "media/2026", ".staged", ".journal",
		"archive/media", "archive/.bonbon-notes", "notes/covers", "notes/.staged",
	)
	write(t, root, "工作/周一.md")
	write(t, root, "随手记.md")

	got, err := Dirs(root)
	if err != nil {
		t.Fatal(err)
	}
	want := []string{
		"archive", "archive/.bonbon-notes", "archive/media",
		"notes", "notes/.staged", "notes/covers",
		"学习", "工作", "工作/会议", "空文件夹",
	}
	if !slices.Equal(got, want) {
		t.Errorf("Dirs() = %v, want %v", got, want)
	}
}

func TestDirsOfAnEmptyRootIsEmpty(t *testing.T) {
	got, err := Dirs(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if got == nil || len(got) != 0 {
		t.Errorf("Dirs(empty) = %#v, want an empty non-nil list", got)
	}
}

func TestDirsReportsAnUnavailableRoot(t *testing.T) {
	if _, err := Dirs(filepath.Join(t.TempDir(), "没插上的盘")); !errors.Is(err, ErrUnavailable) {
		t.Errorf("Dirs(missing root) err = %v, want ErrUnavailable", err)
	}
	file := filepath.Join(t.TempDir(), "x")
	if err := os.WriteFile(file, nil, 0o666); err != nil {
		t.Fatal(err)
	}
	if _, err := Dirs(file); !errors.Is(err, ErrUnavailable) {
		t.Errorf("Dirs(a file) err = %v, want ErrUnavailable", err)
	}
}

func TestDirsReportsAnIncompleteEnumeration(t *testing.T) {
	root := t.TempDir()
	mkdirAll(t, root, "工作/会议", "学习")

	old := walkDir
	t.Cleanup(func() { walkDir = old })
	denied := errors.New("access denied")
	walkDir = func(root string, fn fs.WalkDirFunc) error {
		return filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
			if err == nil && d.IsDir() && d.Name() == "工作" {
				// 模拟 WalkDir 读不了子目录时把错误交给回调：调用方必须上报，不能只给出其余目录。
				return fn(p, d, denied)
			}
			return fn(p, d, err)
		})
	}

	got, err := Dirs(root)
	if !errors.Is(err, denied) {
		t.Fatalf("Dirs(unreadable subdir) = %v, %v; want the enumeration error", got, err)
	}
	if got != nil {
		t.Errorf("Dirs(unreadable subdir) returned %v alongside the error; want no partial list", got)
	}
}

func TestIsAppPathMatchesOnlyRootLevelAppDirs(t *testing.T) {
	cases := map[string]bool{
		".bonbon-notes":           true,
		".bonbon-notes/covers":    true,
		".BONBON-NOTES/Journal/x": true,
		"covers":                  true,
		`covers\a.png`:            true,
		"media/2026/pic.png":      true,
		".staged":                 true,
		"工作/../journal/x":         false,
		"工作/../.journal/x":        true,
		"archive/media":           false,
		"notes/covers":            false,
		"工作/.staged":              false,
		".日记":                     false,
		".obsidian/meta.md":       false,
		".git":                    false,
		"":                        false,
		".":                       false,
		"../covers":               false,
		"/covers":                 false,
		"covers-backup":           false,
		"media2/file":             false,
		"archive/../covers/封面.md": true,
	}
	for rel, want := range cases {
		if got := IsAppPath(rel); got != want {
			t.Errorf("IsAppPath(%q) = %v, want %v", rel, got, want)
		}
	}
}
