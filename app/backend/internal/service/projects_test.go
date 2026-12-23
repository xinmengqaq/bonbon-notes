package service

import (
	"os"
	"path/filepath"
	"testing"

	"tangzhi/internal/errs"
	"tangzhi/internal/projects"
)

func TestProjectSwitch(t *testing.T) {
	appData, a, b := t.TempDir(), t.TempDir(), t.TempDir()
	s := New(appData)
	gen := s.setRoot(a)
	registered := s.RememberProject(gen)
	if !registered.OK {
		t.Fatal(registered)
	}
	first := registered.Data.([]projects.Entry)[0]
	if s.RemoveProject(first).OK {
		t.Fatal("removed current project")
	}
	list, err := projects.Load(appData)
	if err != nil {
		t.Fatal(err)
	}
	if err := list.Remember(b); err != nil {
		t.Fatal(err)
	}
	if err := list.Save(); err != nil {
		t.Fatal(err)
	}
	second := list.Projects[1]
	forged := second
	forged.Path = a + "-other"
	if result := s.OpenProject(forged, gen); result.Code != int(errs.ProjectChanged) {
		t.Fatal(result)
	}
	if err := os.Remove(b); err != nil {
		t.Fatal(err)
	}
	before := s.captureRoot()
	if result := s.OpenProject(second, gen); result.OK || s.captureRoot() != before {
		t.Fatal("lost current project", result)
	}
	if err := os.Mkdir(b, 0o755); err != nil {
		t.Fatal(err)
	}
	result := s.OpenProject(second, gen)
	if !result.OK || result.Data.(Root).Path != b || result.Data.(Root).Gen <= gen {
		t.Fatal(result)
	}
	if s.OpenProject(first, gen).OK || s.RememberProject(gen).OK {
		t.Fatal("accepted old generation")
	}
	if result := s.UnbindRoot(); !result.OK {
		t.Fatal(result)
	}
	if result := s.OpenProject(first, s.captureRoot().gen); !result.OK {
		t.Fatal(result)
	}
	file := filepath.Join(b, "keep.md")
	if err := os.WriteFile(file, []byte("keep"), 0o600); err != nil {
		t.Fatal(err)
	}
	if result := s.RemoveProject(second); !result.OK {
		t.Fatal(result)
	}
	if data, err := os.ReadFile(file); err != nil || string(data) != "keep" {
		t.Fatal("project files affected", err)
	}
}
