package service

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/egoist/mygo"

	"tangzhi/internal/boot"
)

func TestStartupConfigReadFailureKeepsPendingUnknown(t *testing.T) {
	appData, root := t.TempDir(), t.TempDir()
	writeConfigRoot(t, appData, root)
	before := configBytes(t, appData)

	unlock := lockConfigFile(t, appData)
	s := startService(t, appData)
	state := bootStateOf(t, s)
	if state.Root != nil || state.PendingKnown || len(state.Pending) != 0 {
		t.Fatalf("BootState on unreadable config = %+v, want no root and unknown pending", state)
	}
	if res := s.UnbindRoot(); res.OK {
		t.Fatalf("UnbindRoot() = %+v, want refusal while config is unreadable", res)
	}
	state = bootStateOf(t, s)
	if state.Root != nil || state.PendingKnown || len(state.Pending) != 0 {
		t.Errorf("state after refused unbind = %+v, want unknown pending kept", state)
	}
	unlock()
	if got := configBytes(t, appData); !slices.Equal(got, before) {
		t.Errorf("config changed after read failure: %s", got)
	}
}

func TestStartupCorruptConfigIsBackedUpBeforeRebuild(t *testing.T) {
	appData := t.TempDir()
	oldBackup := []byte(`{"root":"D:\\旧库"}`)
	corrupt := []byte(`{"root": `)
	if err := os.WriteFile(filepath.Join(appData, "config.json.bak"), oldBackup, 0o666); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(appData, "config.json"), corrupt, 0o666); err != nil {
		t.Fatal(err)
	}
	s := startService(t, appData)
	state := bootStateOf(t, s)
	if state.Root != nil || !state.PendingKnown || len(state.Pending) != 0 {
		t.Fatalf("BootState after corrupt config = %+v, want empty root and known pending", state)
	}
	if got, err := os.ReadFile(filepath.Join(appData, "config.json.bak")); err != nil || string(got) != string(oldBackup) {
		t.Errorf("old backup = %q, %v; want untouched", got, err)
	}
	if got, err := os.ReadFile(filepath.Join(appData, "config.json.bak.1")); err != nil || string(got) != string(corrupt) {
		t.Errorf("corrupt backup = %q, %v; want original bytes", got, err)
	}
	if _, err := os.Stat(filepath.Join(appData, "config.json")); !os.IsNotExist(err) {
		t.Errorf("corrupt config still at live path: %v", err)
	}
}

func TestPickRootRecoveryFailureWithSaveFailureKeepsPendingAndCanRetryLater(t *testing.T) {
	s, appData, active := startServiceWithPending(t)
	stateBefore := bootStateOf(t, s)
	if len(stateBefore.Pending) != 1 {
		t.Fatalf("setup pending = %v, want one entry", stateBefore.Pending)
	}
	b := stateBefore.Pending[0]
	a := uncertainFailureRoot(t)
	before := configBytes(t, appData)
	oldPick := pickDirectory
	t.Cleanup(func() { pickDirectory = oldPick })
	pickDirectory = func(mygo.OpenDialogOptions) ([]string, error) { return []string{a}, nil }
	restoreConfigSave := makeConfigSaveFail(t, appData)

	res := s.PickRoot(context.Background())
	if res.OK || res.Code != 2008 || res.Op != "PickRoot" {
		t.Fatalf("PickRoot(A) = %+v, want 2008 recovery failure", res)
	}
	state := bootStateOf(t, s)
	if state.Root == nil || *state.Root != active || !slices.Equal(state.Pending, stateBefore.Pending) || !state.PendingKnown {
		t.Errorf("state after failed registration = %+v, want active root and pending %v", state, stateBefore.Pending)
	}
	if got := configBytes(t, appData); !slices.Equal(got, before) {
		t.Errorf("config changed after failed save: %s", got)
	}
	assertUncertainMaterialIntact(t, a)

	if res := s.RetryPendingRoot(a); res.OK {
		t.Fatalf("RetryPendingRoot(unregistered A) = %+v, want failure", res)
	}
	state = bootStateOf(t, s)
	if state.Root == nil || *state.Root != active || !slices.Equal(state.Pending, stateBefore.Pending) {
		t.Errorf("state after unregistered retry = %+v, want unchanged", state)
	}
	assertUncertainMaterialIntact(t, a)

	restoreConfigSave()
	res = s.PickRoot(context.Background())
	if res.OK || res.Code != 2008 {
		t.Fatalf("PickRoot(A) after permissions restored = %+v, want 2008 recovery failure", res)
	}
	wantPending := append(slices.Clone(stateBefore.Pending), a)
	state = bootStateOf(t, s)
	if state.Root == nil || *state.Root != active || !slices.Equal(state.Pending, wantPending) {
		t.Errorf("state after registering A = %+v, want pending %v", state, wantPending)
	}
	cfg, err := boot.Load(appData)
	if err != nil || cfg.Root != active || !slices.Equal(cfg.Pending, wantPending) {
		t.Errorf("config after registering A = %+v, %v; want pending %v", cfg, err, wantPending)
	}

	fixUncertainServiceRoot(t, a)
	if res := s.RetryPendingRoot(a); !res.OK {
		t.Fatalf("RetryPendingRoot(A) after fixing = %+v", res)
	}
	state = bootStateOf(t, s)
	if state.Root == nil || *state.Root != active || !slices.Equal(state.Pending, []string{b}) {
		t.Errorf("state after retry = %+v, want pending [%s]", state, b)
	}
	if got := readFile(t, filepath.Join(a, "notes", "a.md")); got != "A" {
		t.Errorf("restored a.md = %q, want A", got)
	}
	cfg, err = boot.Load(appData)
	if err != nil || cfg.Root != active || !slices.Equal(cfg.Pending, []string{b}) {
		t.Errorf("config after retry = %+v, %v; want pending [%s]", cfg, err, b)
	}
}

func assertUncertainMaterialIntact(t *testing.T, root string) {
	t.Helper()
	if _, err := os.Stat(filepath.Join(root, "notes", "a.md", "blocker")); err != nil {
		t.Errorf("recovery blocker missing: %v", err)
	}
	if got, err := os.ReadFile(filepath.Join(root, ".staged", "x-old-0")); err != nil || string(got) != "A" {
		t.Errorf("staged recovery material = %q, %v; want A", got, err)
	}
	if _, err := os.Stat(filepath.Join(root, ".journal", "x.json")); err != nil {
		t.Errorf("recovery journal missing: %v", err)
	}
}
