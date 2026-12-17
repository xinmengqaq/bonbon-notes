package boot

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"tangzhi/internal/library"
)

func TestUnbindClearsRootKeepsPendingAndFiles(t *testing.T) {
	appData, root := t.TempDir(), t.TempDir()
	makeUncertain(t, root)
	saveConfigForTest(t, appData, Config{Root: root, Pending: []string{root, `D:\另一个故障库`}})

	out, err := Unbind(appData)
	must(t, err)
	wantPending := []string{root, `D:\另一个故障库`}
	if !slices.Equal(out.Pending, wantPending) {
		t.Errorf("Outcome.Pending = %v, want %v", out.Pending, wantPending)
	}
	cfg, err := Load(appData)
	must(t, err)
	if cfg.Root != "" || !slices.Equal(cfg.Pending, wantPending) {
		t.Errorf("config after Unbind = %+v, want empty root and pending %v", cfg, wantPending)
	}
	if b, err := os.ReadFile(filepath.Join(root, filepath.FromSlash(library.StagedDir), "x-old-0")); err != nil || string(b) != "A" {
		t.Errorf("library file changed or removed: %q, %v", b, err)
	}
	if _, err := os.Stat(filepath.Join(root, filepath.FromSlash(library.JournalDir), "x.json")); err != nil {
		t.Errorf("journal changed or removed: %v", err)
	}
}

func TestUnbindWithoutConfigIsNoOp(t *testing.T) {
	appData := t.TempDir()
	out, err := Unbind(appData)
	if err != nil || len(out.Pending) != 0 || out.PendingUnknown {
		t.Fatalf("Unbind() = %+v, %v, want empty success", out, err)
	}
	if _, err := os.Stat(configPath(appData)); !errors.Is(err, fs.ErrNotExist) {
		t.Errorf("Unbind created a config without one: %v", err)
	}
}

func TestUnbindReadFailureKeepsConfigAndMaterial(t *testing.T) {
	appData := t.TempDir()
	saveConfigForTest(t, appData, Config{Root: `D:\旧库`, Pending: []string{`D:\故障库`}})
	before, err := os.ReadFile(configPath(appData))
	must(t, err)

	oldRead := readConfig
	t.Cleanup(func() { readConfig = oldRead })
	readConfig = func(string) ([]byte, error) { return nil, errors.New("read denied") }

	out, err := Unbind(appData)
	if err == nil {
		t.Fatal("Unbind must fail when config cannot be read")
	}
	if !out.PendingUnknown {
		t.Errorf("Outcome.PendingUnknown = false, want true on read failure")
	}
	after, err := os.ReadFile(configPath(appData))
	must(t, err)
	if string(after) != string(before) {
		t.Errorf("config changed after read failure: %s", after)
	}
}

func TestUnbindCorruptConfigKeepsOriginalMaterial(t *testing.T) {
	appData := t.TempDir()
	corrupt := `{"root": `
	must(t, os.WriteFile(configPath(appData), []byte(corrupt), 0o666))

	out, err := Unbind(appData)
	if !errors.Is(err, ErrCorrupted) {
		t.Fatalf("Unbind() err = %v, want ErrCorrupted", err)
	}
	if !out.PendingUnknown {
		t.Errorf("Outcome.PendingUnknown = false, want true on corrupt config")
	}
	got, err := os.ReadFile(configPath(appData))
	must(t, err)
	if string(got) != corrupt {
		t.Errorf("corrupt config was changed: %q", got)
	}
	if _, err := os.Stat(configPath(appData) + ".bak"); !errors.Is(err, fs.ErrNotExist) {
		t.Errorf("Unbind renamed the corrupt config instead of returning an error: %v", err)
	}
}

func TestUnbindSaveFailureKeepsOldConfig(t *testing.T) {
	appData := t.TempDir()
	saveConfigForTest(t, appData, Config{Root: `D:\旧库`, Pending: []string{`D:\故障库`}})
	before, err := os.ReadFile(configPath(appData))
	must(t, err)

	oldSave := writeConfig
	t.Cleanup(func() { writeConfig = oldSave })
	writeConfig = func(string, []byte) error { return errors.New("disk full") }

	out, err := Unbind(appData)
	if err == nil {
		t.Fatal("Unbind must report a config write failure")
	}
	if !slices.Equal(out.Pending, []string{`D:\故障库`}) {
		t.Errorf("Outcome.Pending = %v, want old pending kept", out.Pending)
	}
	after, err := os.ReadFile(configPath(appData))
	must(t, err)
	if string(after) != string(before) {
		t.Errorf("config changed after failed save: %s", after)
	}
	cfg, err := Load(appData)
	must(t, err)
	if cfg.Root != `D:\旧库` || !slices.Equal(cfg.Pending, []string{`D:\故障库`}) {
		t.Errorf("old root or pending was lost: %+v", cfg)
	}
}
