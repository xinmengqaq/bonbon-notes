package settings

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestEditorWidthDefaultsAndRoundTrip(t *testing.T) {
	dir := t.TempDir()
	width, err := LoadEditorWidth(dir)
	if err != nil || width != DefaultEditorWidth {
		t.Fatalf("LoadEditorWidth() = %d, %v, want default", width, err)
	}
	if _, err := os.Stat(EditorWidthPath(dir)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("load created editor.json: %v", err)
	}

	if err := SaveEditorWidth(dir, 1200); err != nil {
		t.Fatal(err)
	}
	width, err = LoadEditorWidth(dir)
	if err != nil || width != 1200 {
		t.Fatalf("LoadEditorWidth() = %d, %v, want 1200", width, err)
	}
	if _, err := os.Stat(filepath.Join(dir, "editor.json")); err != nil {
		t.Fatalf("editor.json missing: %v", err)
	}
}

func TestEditorWidthRejectsOutOfRangeAndKeepsFile(t *testing.T) {
	dir := t.TempDir()
	if err := SaveEditorWidth(dir, 900); err != nil {
		t.Fatal(err)
	}
	for _, width := range []int{-1, 0, MinEditorWidth - 1, MaxEditorWidth + 1} {
		if err := SaveEditorWidth(dir, width); !errors.Is(err, ErrInvalidEditorWidth) {
			t.Errorf("SaveEditorWidth(%d) = %v, want ErrInvalidEditorWidth", width, err)
		}
	}
	got, err := LoadEditorWidth(dir)
	if err != nil || got != 900 {
		t.Fatalf("LoadEditorWidth() = %d, %v, want 900", got, err)
	}
}

func TestEditorWidthCorruptFallsBackAndKeepsFile(t *testing.T) {
	dir := t.TempDir()
	path := EditorWidthPath(dir)
	for _, content := range []string{"broken", `{"width":10}`, `{"width":"wide"}`, `{}`} {
		if err := os.WriteFile(path, []byte(content), 0o666); err != nil {
			t.Fatal(err)
		}
		width, err := LoadEditorWidth(dir)
		if err != nil || width != DefaultEditorWidth {
			t.Fatalf("LoadEditorWidth(%q) = %d, %v, want default", content, width, err)
		}
		after, err := os.ReadFile(path)
		if err != nil || string(after) != content {
			t.Fatalf("corrupt file changed: %q, %v", after, err)
		}
	}
}

func TestEditorWidthWriteFailureKeepsOldFile(t *testing.T) {
	dir := t.TempDir()
	if err := SaveEditorWidth(dir, 1000); err != nil {
		t.Fatal(err)
	}
	original := writeEditorWidthFile
	writeEditorWidthFile = func(string, []byte) error { return errors.New("disk full") }
	t.Cleanup(func() { writeEditorWidthFile = original })

	if err := SaveEditorWidth(dir, 1400); err == nil {
		t.Fatal("write failure accepted")
	}
	width, err := LoadEditorWidth(dir)
	if err != nil || width != 1000 {
		t.Fatalf("old preference lost: %d, %v", width, err)
	}
}
