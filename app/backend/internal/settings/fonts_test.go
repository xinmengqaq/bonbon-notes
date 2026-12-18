package settings

import (
	"os"
	"path/filepath"
	"testing"
)

func TestFontPreferences(t *testing.T) {
	dir := t.TempDir()
	initial, err := LoadFonts(dir)
	if err != nil || initial != (Fonts{"system", "jetbrains"}) {
		t.Fatalf("default: %+v %v", initial, err)
	}
	first := Fonts{"kai", "consolas"}
	if err := SaveFonts(dir, initial, first); err != nil {
		t.Fatal(err)
	}
	if err := SaveFonts(dir, initial, Fonts{"song", "courier"}); err == nil {
		t.Fatal("stale update accepted")
	}
	if err := SaveFonts(dir, first, Fonts{"song", "unknown"}); err == nil {
		t.Fatal("unknown code font accepted")
	}
	if got, err := LoadFonts(dir); err != nil || got != first {
		t.Fatalf("lost choice: %+v %v", got, err)
	}
	if err := SaveFonts(dir, first, initial); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "fonts.json")
	if err := os.WriteFile(path, []byte("broken"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := SaveFonts(dir, initial, first); err == nil {
		t.Fatal("overwrote unreadable preferences")
	}
	if got, err := os.ReadFile(path); err != nil || string(got) != "broken" {
		t.Fatalf("original lost: %v", err)
	}
}
