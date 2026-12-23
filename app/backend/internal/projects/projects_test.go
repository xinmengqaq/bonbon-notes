package projects

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestProjectsBaseline(t *testing.T) {
	dir, root := t.TempDir(), t.TempDir()
	l, err := Load(dir)
	if err != nil || len(l.Projects) != 0 {
		t.Fatal(l, err)
	}
	if err := l.Remember(root); err != nil {
		t.Fatal(err)
	}
	id := l.Projects[0].ID
	l.Projects[0].Name = "个人"
	if err := l.Remember(strings.ToUpper(root)); err != nil {
		t.Fatal(err)
	}
	if err := l.Save(); err != nil {
		t.Fatal(err)
	}
	other, err := Load(dir)
	if err != nil || len(other.Projects) != 1 || other.Projects[0].Name != "个人" || other.Projects[0].ID != id {
		t.Fatal(other, err)
	}
	other.Projects[0].Name = "外部修改"
	if err := other.Save(); err != nil {
		t.Fatal(err)
	}
	if err := l.Save(); !errors.Is(err, ErrChanged) {
		t.Fatalf("stale save: %v", err)
	}
	latest, err := Load(dir)
	if err != nil || latest.Projects[0].Name != "外部修改" {
		t.Fatal(latest, err)
	}
}

func TestProjectsInvalidFile(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "projects.json")
	for _, raw := range []string{"", `null`, `{"version":1,"projects":null}`, `{"version":2,"projects":[]}`, `{"version":1,"projects":[]} junk`} {
		if err := os.WriteFile(path, []byte(raw), 0o600); err != nil {
			t.Fatal(err)
		}
		if _, err := Load(dir); !errors.Is(err, ErrRead) {
			t.Fatalf("%q: %v", raw, err)
		}
		if data, err := os.ReadFile(path); err != nil || string(data) != raw {
			t.Fatal("invalid file overwritten", err)
		}
	}
}
