package boot

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"tangzhi/internal/library"
	"tangzhi/internal/txn"
)

func rollbackBootRoot(t *testing.T) string {
	t.Helper()
	root := t.TempDir()
	for _, d := range []string{"notes", library.StagedDir, library.JournalDir} {
		must(t, os.MkdirAll(filepath.Join(root, filepath.FromSlash(d)), 0o755))
	}
	must(t, os.WriteFile(filepath.Join(root, filepath.FromSlash(library.StagedDir), "x-old-0"), []byte("A"), 0o666))
	j := `{"id":"x","effects":[{"kind":"put","target":"notes/a.md","new":"x-new-0","old":"x-old-0","hadOld":true,"sum":"` +
		txn.Sum([]byte("A2")) + `","oldSum":"` + txn.Sum([]byte("A")) + `"}]}`
	must(t, os.WriteFile(filepath.Join(root, filepath.FromSlash(library.JournalDir), "x.json"), []byte(j), 0o666))
	return root
}

func TestLoadBacksUpCorruptConfigWithoutOverwritingOldBackup(t *testing.T) {
	appData := t.TempDir()
	oldBackup := []byte(`{"root":"D:\\旧库"}`)
	corrupt := []byte(`{"root": `)
	must(t, os.WriteFile(configPath(appData)+".bak", oldBackup, 0o666))
	must(t, os.WriteFile(configPath(appData), corrupt, 0o666))

	cfg, err := Load(appData)
	if !errors.Is(err, ErrCorrupted) || cfg.Root != "" {
		t.Fatalf("Load() = %+v, %v, want ErrCorrupted and empty config", cfg, err)
	}
	if got, err := os.ReadFile(configPath(appData) + ".bak"); err != nil || string(got) != string(oldBackup) {
		t.Errorf("old backup = %q, %v; want it untouched", got, err)
	}
	if got, err := os.ReadFile(configPath(appData) + ".bak.1"); err != nil || string(got) != string(corrupt) {
		t.Errorf("new backup = %q, %v; want the corrupt bytes", got, err)
	}
	if _, err := os.Stat(configPath(appData)); !errors.Is(err, fs.ErrNotExist) {
		t.Errorf("corrupt config still at the live path: %v", err)
	}
	prep := Prepare(appData)
	if prep.Root != "" || !prep.PendingKnown || len(prep.Pending) != 0 {
		t.Errorf("Prepare() = %+v, want no root and known empty pending", prep)
	}
}

func TestLoadBackupFailureKeepsConfigAndStopsRebuild(t *testing.T) {
	appData := t.TempDir()
	oldBackup := []byte(`{"root":"D:\\旧库"}`)
	corrupt := []byte(`{"root": `)
	must(t, os.WriteFile(configPath(appData)+".bak", oldBackup, 0o666))
	must(t, os.WriteFile(configPath(appData), corrupt, 0o666))
	denied := errors.New("rename denied")
	oldBackupFn := backupConfig
	t.Cleanup(func() { backupConfig = oldBackupFn })
	backupConfig = func(src, dst string) error {
		return &os.LinkError{Op: "rename", Old: src, New: dst, Err: denied}
	}

	_, err := Load(appData)
	if !errors.Is(err, ErrBackupFailed) || errors.Is(err, ErrCorrupted) || !errors.Is(err, denied) {
		t.Fatalf("Load() err = %v, want ErrBackupFailed wrapping the rename failure only", err)
	}
	if got, err := os.ReadFile(configPath(appData)); err != nil || string(got) != string(corrupt) {
		t.Errorf("corrupt config changed after failed backup: %q, %v", got, err)
	}
	if got, err := os.ReadFile(configPath(appData) + ".bak"); err != nil || string(got) != string(oldBackup) {
		t.Errorf("old backup changed after failed backup: %q, %v", got, err)
	}
	if _, err := os.Stat(configPath(appData) + ".bak.1"); !errors.Is(err, fs.ErrNotExist) {
		t.Errorf("a new backup was created despite failure: %v", err)
	}

	candidate := t.TempDir()
	out, err := Use(appData, candidate)
	if err == nil || !out.PendingUnknown {
		t.Fatalf("Use() = %+v, %v, want PendingUnknown failure", out, err)
	}
	if _, err := os.Stat(filepath.Join(candidate, library.AppDir)); !errors.Is(err, fs.ErrNotExist) {
		t.Errorf("Use touched the candidate root after backup failure: %v", err)
	}
	if got, err := os.ReadFile(configPath(appData)); err != nil || string(got) != string(corrupt) {
		t.Errorf("config overwritten after failed backup: %q, %v", got, err)
	}

	backupConfig = oldBackupFn
	if _, err := Use(appData, candidate); err != nil {
		t.Fatalf("Use() after permissions restored = %v", err)
	}
	if got, err := os.ReadFile(configPath(appData) + ".bak"); err != nil || string(got) != string(oldBackup) {
		t.Errorf("old backup lost after retry: %q, %v", got, err)
	}
	if got, err := os.ReadFile(configPath(appData) + ".bak.1"); err != nil || string(got) != string(corrupt) {
		t.Errorf("retried backup = %q, %v; want the corrupt bytes", got, err)
	}
	cfg, err := Load(appData)
	if err != nil || cfg.Root != candidate {
		t.Errorf("config after retry = %+v, %v; want root %s", cfg, err, candidate)
	}
}

func TestLoadReadFailureDoesNotBackupOrCreateConfig(t *testing.T) {
	appData := t.TempDir()
	before := []byte(`{"root":"D:\\旧库"}`)
	must(t, os.WriteFile(configPath(appData), before, 0o666))
	denied := errors.New("read denied")
	oldRead := readConfig
	t.Cleanup(func() { readConfig = oldRead })
	readConfig = func(string) ([]byte, error) { return nil, denied }

	if _, err := Load(appData); !errors.Is(err, denied) {
		t.Fatalf("Load() err = %v, want the read failure", err)
	}
	if got, _ := os.ReadFile(configPath(appData)); string(got) != string(before) {
		t.Errorf("config changed after read failure: %q", got)
	}
	if _, err := os.Stat(configPath(appData) + ".bak"); !errors.Is(err, fs.ErrNotExist) {
		t.Errorf("read failure created a backup: %v", err)
	}
	prep := Prepare(appData)
	if prep.Root != "" || prep.PendingKnown || len(prep.Pending) != 0 {
		t.Errorf("Prepare() = %+v, want unknown pending with no root", prep)
	}
	candidate := t.TempDir()
	out, err := Use(appData, candidate)
	if err == nil || !out.PendingUnknown {
		t.Fatalf("Use() = %+v, %v, want unknown failure", out, err)
	}
	if _, err := os.Stat(filepath.Join(candidate, library.AppDir)); !errors.Is(err, fs.ErrNotExist) {
		t.Errorf("Use touched the candidate root after read failure: %v", err)
	}
}

func TestUseRecoveryAndConfigFailureKeepsDiskPendingAndRetries(t *testing.T) {
	appData, b, a := t.TempDir(), t.TempDir(), t.TempDir()
	saveConfigForTest(t, appData, Config{Pending: []string{b}})
	makeUncertain(t, a)
	beforeBytes, err := os.ReadFile(configPath(appData))
	must(t, err)
	staged := filepath.Join(a, filepath.FromSlash(library.StagedDir), "x-old-0")
	journal := filepath.Join(a, filepath.FromSlash(library.JournalDir), "x.json")
	saveDenied := errors.New("disk full")

	oldSave := writeConfig
	t.Cleanup(func() { writeConfig = oldSave })
	writeConfig = func(string, []byte) error { return saveDenied }

	out, err := Use(appData, a)
	if !errors.Is(err, txn.ErrRollbackFailed) || !errors.Is(err, ErrSaveConfig) || !errors.Is(err, saveDenied) {
		t.Fatalf("Use() err = %v, want recovery failure joined with config save failure", err)
	}
	if !slices.Equal(out.Pending, []string{b}) || out.PendingUnknown {
		t.Errorf("Outcome = %+v, want the old disk pending [%s] only", out, b)
	}
	if got, _ := os.ReadFile(configPath(appData)); string(got) != string(beforeBytes) {
		t.Errorf("config changed after failed save: %s", got)
	}
	if _, err := os.Stat(filepath.Join(a, "notes", "a.md", "blocker")); err != nil {
		t.Errorf("recovery material blocker missing: %v", err)
	}
	if got, err := os.ReadFile(staged); err != nil || string(got) != "A" {
		t.Errorf("recovery staged material = %q, %v; want A", got, err)
	}
	if _, err := os.Stat(journal); err != nil {
		t.Errorf("recovery journal missing: %v", err)
	}
	if out, err := Retry(appData, a); !errors.Is(err, ErrNotPending) {
		t.Errorf("Retry(unregistered A) = %+v, %v; want ErrNotPending", out, err)
	}
	if _, err := os.Stat(filepath.Join(a, "notes", "a.md", "blocker")); err != nil {
		t.Errorf("unregistered retry touched recovery material: %v", err)
	}

	writeConfig = oldSave
	out, err = Use(appData, a)
	if !errors.Is(err, txn.ErrRollbackFailed) || errors.Is(err, ErrSaveConfig) {
		t.Fatalf("Use() after permissions restored err = %v, want only recovery failure", err)
	}
	if !slices.Equal(out.Pending, []string{b, a}) {
		t.Errorf("Outcome.Pending = %v, want [%s %s]", out.Pending, b, a)
	}
	cfg, err := Load(appData)
	if err != nil || cfg.Root != "" || !slices.Equal(cfg.Pending, []string{b, a}) {
		t.Errorf("config after successful registration = %+v, %v; want pending [%s %s]", cfg, err, b, a)
	}

	fixUncertain(t, a)
	out, err = Retry(appData, a)
	if err != nil || !out.Recovery.RolledBack() {
		t.Fatalf("Retry(A) = %+v, %v; want recovery success", out, err)
	}
	if !slices.Equal(out.Pending, []string{b}) {
		t.Errorf("Outcome.Pending after retry = %v, want [%s]", out.Pending, b)
	}
	if got := readA(t, a); got != "A" {
		t.Errorf("A restored = %q, want A", got)
	}
	cfg, err = Load(appData)
	if err != nil || cfg.Root != "" || !slices.Equal(cfg.Pending, []string{b}) {
		t.Errorf("config after retry = %+v, %v; want pending [%s]", cfg, err, b)
	}
}

func TestPrepareKeepsPendingWhenRemovingItFailsAndRestartRetries(t *testing.T) {
	appData, root := t.TempDir(), rollbackBootRoot(t)
	saveConfigForTest(t, appData, Config{Root: root, Pending: []string{root}})
	oldSave := writeConfig
	t.Cleanup(func() { writeConfig = oldSave })
	writeConfig = func(string, []byte) error { return errors.New("disk full") }

	prep := Prepare(appData)
	if prep.Root != root || !prep.RolledBack || !prep.PendingKnown || !slices.Equal(prep.Pending, []string{root}) {
		t.Fatalf("Prepare() = %+v, want recovered root with pending kept", prep)
	}
	if got := readA(t, root); got != "A" {
		t.Errorf("restored a.md = %q, want A", got)
	}
	cfg, err := Load(appData)
	if err != nil || cfg.Root != root || !slices.Equal(cfg.Pending, []string{root}) {
		t.Errorf("config after failed pending removal = %+v, %v; want pending kept", cfg, err)
	}

	writeConfig = oldSave
	prep = Prepare(appData)
	if prep.Root != root || prep.RolledBack || len(prep.Pending) != 0 || !prep.PendingKnown {
		t.Fatalf("Prepare() after restart = %+v, want root with pending removed", prep)
	}
	cfg, err = Load(appData)
	if err != nil || cfg.Root != root || len(cfg.Pending) != 0 {
		t.Errorf("config after restarted retry = %+v, %v", cfg, err)
	}
	if got := readA(t, root); got != "A" {
		t.Errorf("restored a.md after restart = %q, want A", got)
	}
}

func TestRetryKeepsPendingWhenRemovalSaveFails(t *testing.T) {
	appData, b, a := t.TempDir(), t.TempDir(), rollbackBootRoot(t)
	saveConfigForTest(t, appData, Config{Root: b, Pending: []string{a}})
	oldSave := writeConfig
	t.Cleanup(func() { writeConfig = oldSave })
	writeConfig = func(string, []byte) error { return errors.New("disk full") }

	out, err := Retry(appData, a)
	if !errors.Is(err, ErrSaveConfig) || errors.Is(err, txn.ErrRollbackFailed) {
		t.Fatalf("Retry() err = %v, want only config save failure", err)
	}
	if !out.Recovery.RolledBack() || !slices.Equal(out.Pending, []string{a}) {
		t.Errorf("Outcome = %+v, want recovery success with pending kept", out)
	}
	cfg, err := Load(appData)
	if err != nil || cfg.Root != b || !slices.Equal(cfg.Pending, []string{a}) {
		t.Errorf("config after failed removal save = %+v, %v; want pending kept", cfg, err)
	}

	writeConfig = oldSave
	out, err = Retry(appData, a)
	if err != nil || len(out.Pending) != 0 {
		t.Fatalf("Retry() after restore = %+v, %v", out, err)
	}
	cfg, err = Load(appData)
	if err != nil || cfg.Root != b || len(cfg.Pending) != 0 {
		t.Errorf("config after retried remove = %+v, %v", cfg, err)
	}
}

func TestPrepareDoesNotPublishPendingWhenAddingItFails(t *testing.T) {
	appData, root := t.TempDir(), t.TempDir()
	makeUncertain(t, root)
	saveConfigForTest(t, appData, Config{Root: root})
	before, err := os.ReadFile(configPath(appData))
	must(t, err)
	oldSave := writeConfig
	t.Cleanup(func() { writeConfig = oldSave })
	writeConfig = func(string, []byte) error { return errors.New("disk full") }

	prep := Prepare(appData)
	if prep.Root != "" || len(prep.Pending) != 0 || !prep.PendingKnown {
		t.Fatalf("Prepare() = %+v, want no root and no unpersisted pending", prep)
	}
	if got, _ := os.ReadFile(configPath(appData)); string(got) != string(before) {
		t.Errorf("config changed after failed pending save: %s", got)
	}
	if _, err := os.Stat(filepath.Join(root, "notes", "a.md", "blocker")); err != nil {
		t.Errorf("recovery material missing after failed pending save: %v", err)
	}
	if got, err := os.ReadFile(filepath.Join(root, filepath.FromSlash(library.StagedDir), "x-old-0")); err != nil || string(got) != "A" {
		t.Errorf("staged recovery material = %q, %v; want A", got, err)
	}
}
