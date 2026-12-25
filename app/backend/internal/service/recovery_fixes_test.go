package service

import (
	"context"
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"github.com/egoist/mygo"

	"tangzhi/internal/boot"
	"tangzhi/internal/logx"
	"tangzhi/internal/txn"
)

func partialRollbackRoot(t *testing.T) string {
	t.Helper()
	root := t.TempDir()
	for _, d := range []string{"notes", "covers", "media", ".staged", ".journal"} {
		if err := os.MkdirAll(filepath.Join(root, d), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(root, ".staged", "x-old-0"), []byte("A"), 0o666); err != nil {
		t.Fatal(err)
	}
	j := `{"id":"x","effects":[{"kind":"put","target":"notes/a.md","new":"x-new-0","old":"x-old-0","hadOld":true,"sum":"` +
		txn.Sum([]byte("A2")) + `","oldSum":"` + txn.Sum([]byte("A")) + `"}]}`
	if err := os.WriteFile(filepath.Join(root, ".journal", "x.json"), []byte(j), 0o666); err != nil {
		t.Fatal(err)
	}
	return root
}

func uncertainFailureRoot(t *testing.T) string {
	t.Helper()
	root := partialRollbackRoot(t)
	if err := os.MkdirAll(filepath.Join(root, "notes", "a.md", "blocker"), 0o755); err != nil {
		t.Fatal(err)
	}
	return root
}

func fixUncertainServiceRoot(t *testing.T, root string) {
	t.Helper()
	if err := os.RemoveAll(filepath.Join(root, "notes", "a.md")); err != nil {
		t.Fatal(err)
	}
}

func startService(t *testing.T, appData string) *Service {
	t.Helper()
	t.Cleanup(func() { logx.Flush(time.Second) })
	s := New(appData)
	s.now = func() time.Time { return savedAt }
	s.watchInterval = time.Hour
	Start(s)
	t.Cleanup(func() { Stop(s) })
	return s
}

func bootStateOf(t *testing.T, s *Service) BootState {
	t.Helper()
	res := s.BootState()
	if !res.OK {
		t.Fatalf("BootState() = %+v", res)
	}
	state, ok := res.Data.(BootState)
	if !ok {
		t.Fatalf("BootState data = %T", res.Data)
	}
	return state
}

func TestStartupRollbackSignalIsConsumedOnceByBootState(t *testing.T) {
	appData := t.TempDir()
	root := partialRollbackRoot(t)
	writeConfigRoot(t, appData, root)
	s := startService(t, appData)

	first := bootStateOf(t, s)
	if first.Root == nil || *first.Root != root || !first.Recovered {
		t.Fatalf("first BootState = %+v, want root with recovered signal", first)
	}
	second := bootStateOf(t, s)
	if second.Root == nil || *second.Root != root || second.Recovered {
		t.Fatalf("second BootState = %+v, want recovered consumed", second)
	}
	if got := readFile(t, filepath.Join(root, "notes", "a.md")); got != "A" {
		t.Errorf("startup recovery restored a.md = %q, want A", got)
	}
}

func writeConfigRoot(t *testing.T, appData, root string) {
	t.Helper()
	data, err := json.Marshal(map[string]string{"root": root})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(appData, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(appData, "config.json"), data, 0o666); err != nil {
		t.Fatal(err)
	}
}

func TestPickRootCancelKeepsCurrentLibraryUnchanged(t *testing.T) {
	appData, rootA := t.TempDir(), t.TempDir()
	writeNote(t, rootA, "notes/甲.md", "---\nid: a\n---\n甲\n")
	s := startServiceAt(t, appData, rootA)
	listed(t, s)
	beforeSeen := snapshotServiceIndex(s)
	oldPick := pickDirectory
	t.Cleanup(func() { pickDirectory = oldPick })
	pickDirectory = func(mygo.OpenDialogOptions) ([]string, error) { return nil, nil }

	res := s.PickRoot(context.Background())
	if !res.OK || res.Data != nil || res.Op != "" {
		t.Fatalf("PickRoot() cancel = %+v, want ok with no data", res)
	}
	state := bootStateOf(t, s)
	if state.Root == nil || *state.Root != rootA || state.Recovered {
		t.Errorf("BootState after cancel = %+v", state)
	}
	if seen := snapshotServiceIndex(s); seen["notes/甲.md"].Path != beforeSeen["notes/甲.md"].Path {
		t.Errorf("index changed on cancel: %v", seen)
	}
}

func startServiceAt(t *testing.T, appData, root string) *Service {
	t.Helper()
	if _, err := boot.Use(appData, root); err != nil {
		t.Fatal(err)
	}
	return startService(t, appData)
}

func TestPickRootFailureKeepsCurrentIndexAndRecordsPending(t *testing.T) {
	appData, rootA := t.TempDir(), t.TempDir()
	writeNote(t, rootA, "notes/甲.md", "---\nid: a\n---\n甲\n")
	s := startServiceAt(t, appData, rootA)
	listed(t, s)
	beforeSeen := snapshotServiceIndex(s)
	bad := uncertainFailureRoot(t)

	oldPick := pickDirectory
	t.Cleanup(func() { pickDirectory = oldPick })
	pickDirectory = func(mygo.OpenDialogOptions) ([]string, error) { return []string{bad}, nil }

	res := s.PickRoot(context.Background())
	if res.OK || res.Code != 2008 || res.Op != "PickRoot" {
		t.Fatalf("PickRoot() = %+v, want 2008 RollbackFailed", res)
	}
	state := bootStateOf(t, s)
	if state.Root == nil || *state.Root != rootA {
		t.Errorf("BootState root changed after failed pick: %+v", state)
	}
	if !slices.Contains(state.Pending, bad) {
		t.Errorf("pending = %v, want [%s]", state.Pending, bad)
	}
	if seen := snapshotServiceIndex(s); seen["notes/甲.md"].Path != beforeSeen["notes/甲.md"].Path {
		t.Errorf("current library index changed after failed pick: %v", seen)
	}
	if notes := listed(t, s); len(notes) != 1 || notes[0].Path != "notes/甲.md" {
		t.Errorf("current library List changed: %v", notes)
	}
	if _, err := os.Stat(filepath.Join(bad, "notes", "a.md", "blocker")); err != nil {
		t.Errorf("faulty root recovery material was touched: %v", err)
	}
	cfg, err := boot.Load(appData)
	if err != nil || cfg.Root != rootA || !slices.Contains(cfg.Pending, bad) {
		t.Errorf("config after failed pick = %+v, %v", cfg, err)
	}
	// 选择取消不能丢待恢复入口：cancel leaves config/pending unchanged.
	pickDirectory = func(mygo.OpenDialogOptions) ([]string, error) { return nil, nil }
	cancel := s.PickRoot(context.Background())
	if !cancel.OK || cancel.Data != nil {
		t.Fatalf("cancel after failure = %+v", cancel)
	}
	if state := bootStateOf(t, s); !slices.Contains(state.Pending, bad) {
		t.Errorf("pending lost after cancel: %v", state.Pending)
	}
}

func TestPickRootMissingOrProbeFailureKeepsCurrentRoot(t *testing.T) {
	appData, rootA := t.TempDir(), t.TempDir()
	writeNote(t, rootA, "notes/甲.md", "---\nid: a\n---\n甲\n")
	s := startServiceAt(t, appData, rootA)
	listed(t, s)
	beforeSeen := snapshotServiceIndex(s)
	oldPick := pickDirectory
	t.Cleanup(func() { pickDirectory = oldPick })
	missing := filepath.Join(t.TempDir(), "不存在")
	pickDirectory = func(mygo.OpenDialogOptions) ([]string, error) { return []string{missing}, nil }

	res := s.PickRoot(context.Background())
	if res.OK || res.Code != 4003 || res.Op != "PickRoot" {
		t.Fatalf("PickRoot(missing) = %+v, want 4003", res)
	}
	state := bootStateOf(t, s)
	if state.Root == nil || *state.Root != rootA || len(state.Pending) != 0 {
		t.Errorf("state after missing root pick = %+v", state)
	}
	if seen := snapshotServiceIndex(s); seen["notes/甲.md"].Path != beforeSeen["notes/甲.md"].Path {
		t.Errorf("index changed on missing root pick: %v", seen)
	}
	if _, err := os.Stat(missing); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("the missing root was recreated: %v", err)
	}
}

func TestPickRootRecoveredSuccessReturnsSignalAndSwitchesRoot(t *testing.T) {
	appData, rootA := t.TempDir(), t.TempDir()
	writeNote(t, rootA, "notes/甲.md", "---\nid: a\n---\n甲\n")
	s := startServiceAt(t, appData, rootA)
	listed(t, s)
	rootC := partialRollbackRoot(t)

	oldPick := pickDirectory
	t.Cleanup(func() { pickDirectory = oldPick })
	pickDirectory = func(mygo.OpenDialogOptions) ([]string, error) { return []string{rootC}, nil }

	res := s.PickRoot(context.Background())
	if !res.OK {
		t.Fatalf("PickRoot() = %+v", res)
	}
	info, ok := res.Data.(Root)
	if !ok || info.Path != rootC || !info.Recovered {
		t.Fatalf("PickRoot data = %#v, want Root{%s recovered}", res.Data, rootC)
	}
	state := bootStateOf(t, s)
	if state.Root == nil || *state.Root != rootC || state.Recovered || len(state.Pending) != 0 {
		t.Errorf("BootState after pick = %+v", state)
	}
	if got := readFile(t, filepath.Join(rootC, "notes", "a.md")); got != "A" {
		t.Errorf("recovered file = %q, want A", got)
	}
	if notes := listed(t, s); len(notes) != 1 || notes[0].Path != "notes/a.md" {
		t.Errorf("List after switch = %v", notes)
	}
}

func startServiceWithPending(t *testing.T) (s *Service, appData, active string) {
	t.Helper()
	appData, active = t.TempDir(), t.TempDir()
	writeNote(t, active, "notes/甲.md", "---\nid: a\n---\n甲\n")
	if _, err := boot.Use(appData, active); err != nil {
		t.Fatal(err)
	}
	bad := uncertainFailureRoot(t)
	if _, err := boot.Use(appData, bad); !errors.Is(err, txn.ErrRollbackFailed) {
		t.Fatalf("Use(bad) err = %v, want ErrRollbackFailed", err)
	}
	s = startService(t, appData)
	state := bootStateOf(t, s)
	if state.Root == nil || *state.Root != active || !slices.Contains(state.Pending, bad) {
		t.Fatalf("setup state = %+v, want active root with pending", state)
	}
	return s, appData, active
}

func configBytes(t *testing.T, appData string) []byte {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(appData, "config.json"))
	if err != nil {
		t.Fatal(err)
	}
	return data
}

func TestPickRootConfigReadFailureKeepsPendingAndActiveRoot(t *testing.T) {
	s, appData, active := startServiceWithPending(t)
	stateBefore := bootStateOf(t, s)
	before := configBytes(t, appData)
	newRoot := t.TempDir()
	oldPick := pickDirectory
	t.Cleanup(func() { pickDirectory = oldPick })
	pickDirectory = func(mygo.OpenDialogOptions) ([]string, error) { return []string{newRoot}, nil }

	unlock := lockConfigFile(t, appData)
	res := s.PickRoot(context.Background())
	unlock()

	if res.OK {
		t.Fatalf("PickRoot() = %+v, want failure when config cannot be read", res)
	}
	state := bootStateOf(t, s)
	if state.Root == nil || *state.Root != active {
		t.Errorf("active root = %v, want %s", state.Root, active)
	}
	if !slices.Equal(state.Pending, stateBefore.Pending) {
		t.Errorf("pending = %v, want %v kept", state.Pending, stateBefore.Pending)
	}
	if got := configBytes(t, appData); !slices.Equal(got, before) {
		t.Errorf("config changed after read failure: %s", got)
	}
	if notes := listed(t, s); len(notes) != 1 || notes[0].Path != "notes/甲.md" {
		t.Errorf("active library List changed: %v", notes)
	}
	if _, err := os.Stat(filepath.Join(newRoot, "notes")); !errors.Is(err, fs.ErrNotExist) {
		t.Errorf("a failed config read touched the candidate root: %v", err)
	}
}

func TestRetryPendingRootConfigReadFailureKeepsPendingAndActiveRoot(t *testing.T) {
	s, appData, active := startServiceWithPending(t)
	stateBefore := bootStateOf(t, s)
	bad := stateBefore.Pending[0]
	before := configBytes(t, appData)

	unlock := lockConfigFile(t, appData)
	res := s.RetryPendingRoot(bad)
	unlock()

	if res.OK {
		t.Fatalf("RetryPendingRoot() = %+v, want failure when config cannot be read", res)
	}
	state := bootStateOf(t, s)
	if state.Root == nil || *state.Root != active {
		t.Errorf("active root = %v, want %s", state.Root, active)
	}
	if !slices.Equal(state.Pending, stateBefore.Pending) {
		t.Errorf("pending = %v, want %v kept", state.Pending, stateBefore.Pending)
	}
	if got := configBytes(t, appData); !slices.Equal(got, before) {
		t.Errorf("config changed after read failure: %s", got)
	}
}

func TestPickRootSaveFailureDoesNotPublishUnpersistedPending(t *testing.T) {
	s, appData, active := startServiceWithPending(t)
	stateBefore := bootStateOf(t, s)
	before := configBytes(t, appData)
	newBad := uncertainFailureRoot(t)
	oldPick := pickDirectory
	t.Cleanup(func() { pickDirectory = oldPick })
	pickDirectory = func(mygo.OpenDialogOptions) ([]string, error) { return []string{newBad}, nil }
	makeConfigSaveFail(t, appData)

	res := s.PickRoot(context.Background())
	if res.OK || res.Code != 2008 {
		t.Fatalf("PickRoot() = %+v, want 2008 when the new pending cannot be persisted", res)
	}
	state := bootStateOf(t, s)
	if state.Root == nil || *state.Root != active {
		t.Errorf("active root = %v, want %s", state.Root, active)
	}
	if !slices.Equal(state.Pending, stateBefore.Pending) {
		t.Errorf("pending = %v, want the persisted %v, not unpersisted new pending", state.Pending, stateBefore.Pending)
	}
	if slices.Contains(state.Pending, newBad) {
		t.Errorf("pending published the unpersisted root: %v", state.Pending)
	}
	if got := configBytes(t, appData); !slices.Equal(got, before) {
		t.Errorf("config changed after failed save: %s", got)
	}
	if _, err := os.Stat(filepath.Join(newBad, "notes", "a.md", "blocker")); err != nil {
		t.Errorf("faulty root recovery material was touched: %v", err)
	}
}

func TestPickRootSaveFailureOnSuccessKeepsActiveRootAndPending(t *testing.T) {
	s, appData, active := startServiceWithPending(t)
	stateBefore := bootStateOf(t, s)
	before := configBytes(t, appData)
	newRoot := t.TempDir()
	oldPick := pickDirectory
	t.Cleanup(func() { pickDirectory = oldPick })
	pickDirectory = func(mygo.OpenDialogOptions) ([]string, error) { return []string{newRoot}, nil }
	makeConfigSaveFail(t, appData)

	res := s.PickRoot(context.Background())
	if res.OK {
		t.Fatalf("PickRoot() = %+v, want failure when config cannot be saved", res)
	}
	state := bootStateOf(t, s)
	if state.Root == nil || *state.Root != active {
		t.Errorf("active root = %v, want %s", state.Root, active)
	}
	if !slices.Equal(state.Pending, stateBefore.Pending) {
		t.Errorf("pending = %v, want %v", state.Pending, stateBefore.Pending)
	}
	if got := configBytes(t, appData); !slices.Equal(got, before) {
		t.Errorf("config changed after failed save: %s", got)
	}
}

func TestPickRootPersistsNewPendingWhenSaveSucceeds(t *testing.T) {
	s, appData, active := startServiceWithPending(t)
	stateBefore := bootStateOf(t, s)
	newBad := uncertainFailureRoot(t)
	oldPick := pickDirectory
	t.Cleanup(func() { pickDirectory = oldPick })
	pickDirectory = func(mygo.OpenDialogOptions) ([]string, error) { return []string{newBad}, nil }

	res := s.PickRoot(context.Background())
	if res.OK || res.Code != 2008 {
		t.Fatalf("PickRoot() = %+v, want 2008", res)
	}
	wantPending := append(slices.Clone(stateBefore.Pending), newBad)
	state := bootStateOf(t, s)
	if state.Root == nil || *state.Root != active {
		t.Errorf("active root = %v, want %s unchanged", state.Root, active)
	}
	if !slices.Equal(state.Pending, wantPending) {
		t.Errorf("pending = %v, want %v including the persisted new root", state.Pending, wantPending)
	}
	cfg, err := boot.Load(appData)
	if err != nil || cfg.Root != active || !slices.Equal(cfg.Pending, wantPending) {
		t.Errorf("config = %+v, %v; want root %s pending %v", cfg, err, active, wantPending)
	}
}

func TestPickRootSuccessUpdatesRootAndKeepsPending(t *testing.T) {
	s, appData, _ := startServiceWithPending(t)
	stateBefore := bootStateOf(t, s)
	normalC := t.TempDir()
	writeNote(t, normalC, "notes/丙.md", "---\nid: c\n---\n丙\n")
	oldPick := pickDirectory
	t.Cleanup(func() { pickDirectory = oldPick })
	pickDirectory = func(mygo.OpenDialogOptions) ([]string, error) { return []string{normalC}, nil }

	res := s.PickRoot(context.Background())
	if !res.OK {
		t.Fatalf("PickRoot() = %+v", res)
	}
	state := bootStateOf(t, s)
	if state.Root == nil || *state.Root != normalC || state.Recovered {
		t.Errorf("state after pick = %+v, want new root", state)
	}
	if !slices.Equal(state.Pending, stateBefore.Pending) {
		t.Errorf("pending = %v, want %v kept", state.Pending, stateBefore.Pending)
	}
	cfg, err := boot.Load(appData)
	if err != nil || cfg.Root != normalC || !slices.Equal(cfg.Pending, stateBefore.Pending) {
		t.Errorf("config = %+v, %v; want root %s pending %v", cfg, err, normalC, stateBefore.Pending)
	}
	if notes := listed(t, s); len(notes) != 1 || notes[0].Path != "notes/丙.md" {
		t.Errorf("List after switch = %v", notes)
	}
}

func TestRetryPendingRootSaveFailureKeepsPendingAndActiveRoot(t *testing.T) {
	s, appData, active := startServiceWithPending(t)
	stateBefore := bootStateOf(t, s)
	bad := stateBefore.Pending[0]
	before := configBytes(t, appData)
	fixUncertainServiceRoot(t, bad)
	makeConfigSaveFail(t, appData)

	res := s.RetryPendingRoot(bad)
	if res.OK {
		t.Fatalf("RetryPendingRoot() = %+v, want failure when config cannot be saved", res)
	}
	state := bootStateOf(t, s)
	if state.Root == nil || *state.Root != active {
		t.Errorf("active root = %v, want %s", state.Root, active)
	}
	if !slices.Equal(state.Pending, stateBefore.Pending) {
		t.Errorf("pending = %v, want %v kept", state.Pending, stateBefore.Pending)
	}
	if got := configBytes(t, appData); !slices.Equal(got, before) {
		t.Errorf("config changed after failed save: %s", got)
	}
	if got := readFile(t, filepath.Join(bad, "notes", "a.md")); got != "A" {
		t.Errorf("retried root recovery result = %q, want A", got)
	}
}

func TestRetryPendingRootSuccessUpdatesConfigWithoutSwitchingActiveRoot(t *testing.T) {
	appData, active := t.TempDir(), t.TempDir()
	writeNote(t, active, "notes/甲.md", "---\nid: a\n---\n甲\n")
	if _, err := boot.Use(appData, active); err != nil {
		t.Fatal(err)
	}
	bad1 := uncertainFailureRoot(t)
	bad2 := uncertainFailureRoot(t)
	for _, bad := range []string{bad1, bad2} {
		if _, err := boot.Use(appData, bad); !errors.Is(err, txn.ErrRollbackFailed) {
			t.Fatalf("Use(%s) err = %v, want ErrRollbackFailed", bad, err)
		}
	}
	s := startService(t, appData)
	stateBefore := bootStateOf(t, s)
	if !slices.Equal(stateBefore.Pending, []string{bad1, bad2}) {
		t.Fatalf("setup pending = %v, want both faulty roots", stateBefore.Pending)
	}
	fixUncertainServiceRoot(t, bad1)
	if res := s.RetryPendingRoot(bad1); !res.OK {
		t.Fatalf("RetryPendingRoot(bad1) = %+v", res)
	}
	state := bootStateOf(t, s)
	if state.Root == nil || *state.Root != active || !slices.Equal(state.Pending, []string{bad2}) {
		t.Errorf("state after retrying bad1 = %+v, want active root and pending [%s]", state, bad2)
	}
	cfg, err := boot.Load(appData)
	if err != nil || cfg.Root != active || !slices.Equal(cfg.Pending, []string{bad2}) {
		t.Errorf("config after retrying bad1 = %+v, %v", cfg, err)
	}
	fixUncertainServiceRoot(t, bad2)
	if res := s.RetryPendingRoot(bad2); !res.OK {
		t.Fatalf("RetryPendingRoot(bad2) = %+v", res)
	}
	state = bootStateOf(t, s)
	if state.Root == nil || *state.Root != active || len(state.Pending) != 0 {
		t.Errorf("state after retrying bad2 = %+v, want active root and empty pending", state)
	}
	cfg, err = boot.Load(appData)
	if err != nil || cfg.Root != active || len(cfg.Pending) != 0 {
		t.Errorf("config after retrying bad2 = %+v, %v", cfg, err)
	}
}

func TestRetryPendingRootRecoversWithoutSwitchingActiveRoot(t *testing.T) {
	appData, rootA := t.TempDir(), t.TempDir()
	writeNote(t, rootA, "notes/甲.md", "---\nid: a\n---\n甲\n")
	s := startServiceAt(t, appData, rootA)
	listed(t, s)
	bad := uncertainFailureRoot(t)
	oldPick := pickDirectory
	t.Cleanup(func() { pickDirectory = oldPick })
	pickDirectory = func(mygo.OpenDialogOptions) ([]string, error) { return []string{bad}, nil }
	if res := s.PickRoot(context.Background()); res.OK || res.Code != 2008 {
		t.Fatalf("PickRoot(bad) = %+v, want 2008", res)
	}
	if state := bootStateOf(t, s); !slices.Contains(state.Pending, bad) {
		t.Fatalf("pending = %v, want bad root", state.Pending)
	}
	fixUncertainServiceRoot(t, bad)

	res := s.RetryPendingRoot(bad)
	if !res.OK {
		t.Fatalf("RetryPendingRoot() = %+v", res)
	}
	state := bootStateOf(t, s)
	if state.Root == nil || *state.Root != rootA {
		t.Errorf("active root changed after retrying pending: %+v", state)
	}
	if len(state.Pending) != 0 {
		t.Errorf("pending after retry = %v, want empty", state.Pending)
	}
	if got := readFile(t, filepath.Join(bad, "notes", "a.md")); got != "A" {
		t.Errorf("retried root restored file = %q, want A", got)
	}
	if got := readFile(t, filepath.Join(rootA, "notes", "甲.md")); got == "" {
		t.Error("active library was touched by retrying another root")
	}
	cfg, err := boot.Load(appData)
	if err != nil || cfg.Root != rootA || len(cfg.Pending) != 0 {
		t.Errorf("config after retry = %+v, %v; want root %s without pending", cfg, err, rootA)
	}
}

func TestPickRootFaultyRootThenSwitchToNormalKeepsPendingAcrossRestart(t *testing.T) {
	appData, a := t.TempDir(), t.TempDir()
	// 先以正常库 A 启动，再选故障库 B 失败，不改当前根；随后改选正常库 C；重启仍进入正常根且保留 B。
	writeNote(t, a, "notes/甲.md", "---\nid: a\n---\nA\n")
	s := startServiceAt(t, appData, a)
	listed(t, s)
	bad := uncertainFailureRoot(t)
	normalC := t.TempDir()
	writeNote(t, normalC, "notes/丙.md", "---\nid: c\n---\nC\n")
	oldPick := pickDirectory
	t.Cleanup(func() { pickDirectory = oldPick })
	pickDirectory = func(mygo.OpenDialogOptions) ([]string, error) { return []string{bad}, nil }
	if res := s.PickRoot(context.Background()); res.OK {
		t.Fatalf("PickRoot(bad) = %+v, want failure", res)
	}
	pickDirectory = func(mygo.OpenDialogOptions) ([]string, error) { return []string{normalC}, nil }
	if res := s.PickRoot(context.Background()); !res.OK {
		t.Fatalf("PickRoot(C) = %+v", res)
	}
	state := bootStateOf(t, s)
	if state.Root == nil || *state.Root != normalC || !slices.Contains(state.Pending, bad) {
		t.Fatalf("state after switching to C = %+v", state)
	}
	Stop(s)
	// 重启进入 C，不自动重试 B。
	s2 := startService(t, appData)
	state2 := bootStateOf(t, s2)
	if state2.Root == nil || *state2.Root != normalC || !slices.Contains(state2.Pending, bad) {
		t.Fatalf("state after restart = %+v", state2)
	}
	// 修复 B 后重试成功，当前仍是 C。
	fixUncertainServiceRoot(t, bad)
	if res := s2.RetryPendingRoot(bad); !res.OK {
		t.Fatalf("RetryPendingRoot(bad) = %+v", res)
	}
	state3 := bootStateOf(t, s2)
	if state3.Root == nil || *state3.Root != normalC || len(state3.Pending) != 0 {
		t.Errorf("state after retry = %+v", state3)
	}
}

func TestBootStateShapeCarriesRecoveryAndPending(t *testing.T) {
	appData, rootA := t.TempDir(), t.TempDir()
	writeNote(t, rootA, "notes/甲.md", "---\nid: a\n---\n甲\n")
	s := startServiceAt(t, appData, rootA)
	state := bootStateOf(t, s)
	if state.Root == nil || *state.Root != rootA {
		t.Fatalf("state = %+v", state)
	}
	if state.Recovered || len(state.Pending) != 0 {
		t.Errorf("fresh start state = %+v, want no recovery or pending", state)
	}
}

var _ = txn.Sum
