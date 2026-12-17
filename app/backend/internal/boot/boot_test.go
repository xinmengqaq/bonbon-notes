package boot

import (
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"go.uber.org/zap"
	"go.uber.org/zap/zaptest/observer"

	"tangzhi/internal/library"
	"tangzhi/internal/txn"
)

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func use(t *testing.T, appData, root string) (Outcome, error) {
	t.Helper()
	return Use(appData, root)
}

func isDir(t *testing.T, path string) bool {
	t.Helper()
	info, err := os.Stat(path)
	return err == nil && info.IsDir()
}

func saveConfigForTest(t *testing.T, appData string, cfg Config) {
	t.Helper()
	data, err := json.Marshal(cfg)
	if err != nil {
		t.Fatal(err)
	}
	must(t, os.MkdirAll(appData, 0o755))
	must(t, os.WriteFile(configPath(appData), data, 0o666))
}

// makeUncertain 造一个恢复会失败（ErrRollbackFailed）的库：a.md 被目录占住，旧内容在事务暂存里。
func makeUncertain(t *testing.T, root string) {
	t.Helper()
	for _, d := range []string{"notes", library.StagedDir, library.JournalDir} {
		must(t, os.MkdirAll(filepath.Join(root, filepath.FromSlash(d)), 0o755))
	}
	must(t, os.MkdirAll(filepath.Join(root, "notes", "a.md", "blocker"), 0o755))
	must(t, os.WriteFile(filepath.Join(root, filepath.FromSlash(library.StagedDir), "x-old-0"), []byte("A"), 0o666))
	j := `{"id":"x","effects":[{"kind":"put","target":"notes/a.md","new":"x-new-0","old":"x-old-0","hadOld":true,"sum":"` +
		txn.Sum([]byte("A2")) + `","oldSum":"` + txn.Sum([]byte("A")) + `"}]}`
	must(t, os.WriteFile(filepath.Join(root, filepath.FromSlash(library.JournalDir), "x.json"), []byte(j), 0o666))
}

// makeLegacyUncertain 按 0.1.0 的旧目录摆同样的待恢复材料，验证升级后的旧库还能恢复。
func makeLegacyUncertain(t *testing.T, root string) {
	t.Helper()
	for _, d := range []string{"notes", library.LegacyStagedDir, library.LegacyJournalDir} {
		must(t, os.MkdirAll(filepath.Join(root, d), 0o755))
	}
	must(t, os.MkdirAll(filepath.Join(root, "notes", "a.md", "blocker"), 0o755))
	must(t, os.WriteFile(filepath.Join(root, library.LegacyStagedDir, "x-old-0"), []byte("A"), 0o666))
	j := `{"id":"x","effects":[{"kind":"put","target":"notes/a.md","new":"x-new-0","old":"x-old-0","hadOld":true,"sum":"` +
		txn.Sum([]byte("A2")) + `","oldSum":"` + txn.Sum([]byte("A")) + `"}]}`
	must(t, os.WriteFile(filepath.Join(root, library.LegacyJournalDir, "x.json"), []byte(j), 0o666))
}

func fixUncertain(t *testing.T, root string) {
	t.Helper()
	must(t, os.RemoveAll(filepath.Join(root, "notes", "a.md")))
}

func TestUseLaysOutRootAndRemembersIt(t *testing.T) {
	appData, root := t.TempDir(), t.TempDir()
	_, err := use(t, appData, root)
	must(t, err)

	for _, d := range []string{library.AppDir, library.StagedDir, library.JournalDir} {
		if !isDir(t, filepath.Join(root, filepath.FromSlash(d))) {
			t.Errorf("%s is not a directory after Use", d)
		}
	}
	for _, d := range []string{"notes", "covers", "media", ".staged", ".journal"} {
		if _, err := os.Stat(filepath.Join(root, d)); !errors.Is(err, fs.ErrNotExist) {
			t.Errorf("Use created the legacy directory %s: %v", d, err)
		}
	}
	if ents, _ := os.ReadDir(filepath.Join(root, filepath.FromSlash(library.StagedDir))); len(ents) != 0 {
		t.Errorf("the write probe left files behind: %v", ents)
	}
	cfg, err := Load(appData)
	if err != nil || cfg.Root != root {
		t.Fatalf("Load() = %+v, %v, want root %s", cfg, err, root)
	}
	if got := Prepare(appData); got.Root != root {
		t.Errorf("Prepare().Root = %q, want the remembered root", got.Root)
	}
	if got := Prepare(appData); got.Root != root || got.RolledBack {
		t.Errorf("Prepare() second = %+v, want root without recovery signal", got)
	}
}

func TestLegacyTxnDirsAreRecoveredThenRemoved(t *testing.T) {
	appData, root := t.TempDir(), t.TempDir()
	makeLegacyUncertain(t, root)

	if out, err := use(t, appData, root); !errors.Is(err, txn.ErrRollbackFailed) {
		t.Fatalf("Use(legacy uncertain) = %+v, %v, want ErrRollbackFailed", out, err)
	}
	fixUncertain(t, root)
	out, err := use(t, appData, root)
	if err != nil || !out.Recovery.RolledBack() {
		t.Fatalf("Use(legacy fixed) = %+v, %v, want rollback success", out, err)
	}
	if got := readA(t, root); got != "A" {
		t.Errorf("restored a.md = %q, want A", got)
	}
	for _, d := range []string{library.LegacyStagedDir, library.LegacyJournalDir} {
		if _, err := os.Stat(filepath.Join(root, d)); !errors.Is(err, fs.ErrNotExist) {
			t.Errorf("legacy txn dir %s survived a successful recovery: %v", d, err)
		}
	}
	for _, d := range []string{library.AppDir, library.StagedDir, library.JournalDir} {
		if !isDir(t, filepath.Join(root, filepath.FromSlash(d))) {
			t.Errorf("%s is not a directory after upgrading a legacy root", d)
		}
	}
}

func TestLegacyJournalFailureKeepsMaterialsAndPending(t *testing.T) {
	appData, root := t.TempDir(), t.TempDir()
	must(t, os.MkdirAll(filepath.Join(root, "notes"), 0o755))
	must(t, os.MkdirAll(filepath.Join(root, library.LegacyStagedDir), 0o755))
	keep := []byte("not a directory")
	journalFile := filepath.Join(root, library.LegacyJournalDir)
	must(t, os.WriteFile(journalFile, keep, 0o666))
	staged := filepath.Join(root, library.LegacyStagedDir, "x-old-0")
	must(t, os.WriteFile(staged, []byte("A"), 0o666))

	out, err := use(t, appData, root)
	if !errors.Is(err, txn.ErrRollbackFailed) || errors.Is(err, ErrNotWritable) {
		t.Fatalf("Use() = %+v, %v, want ErrRollbackFailed without ErrNotWritable", out, err)
	}
	if !slices.Equal(out.Pending, []string{root}) {
		t.Errorf("Pending = %v, want [%s]", out.Pending, root)
	}
	if b, err := os.ReadFile(journalFile); err != nil || string(b) != string(keep) {
		t.Errorf("legacy journal file was changed: %q, %v", b, err)
	}
	if b, err := os.ReadFile(staged); err != nil || string(b) != "A" {
		t.Errorf("legacy staged material was changed: %q, %v", b, err)
	}
}

func TestUseRejectsRootItCannotWriteTo(t *testing.T) {
	appData, parent := t.TempDir(), t.TempDir()
	notAFolder := filepath.Join(parent, "a.txt")
	must(t, os.WriteFile(notAFolder, []byte("x"), 0o666))

	if _, err := use(t, appData, notAFolder); !errors.Is(err, ErrNotWritable) {
		t.Fatalf("Use() err = %v, want ErrNotWritable", err)
	}
	if _, err := os.Stat(configPath(appData)); !errors.Is(err, fs.ErrNotExist) {
		t.Errorf("a root that was refused must not be remembered: %v", err)
	}

	missing := filepath.Join(parent, "没插上的盘")
	if _, err := use(t, appData, missing); !errors.Is(err, ErrNotWritable) {
		t.Fatalf("Use(missing) err = %v, want ErrNotWritable", err)
	}
	if _, err := os.Stat(missing); !errors.Is(err, fs.ErrNotExist) {
		t.Errorf("a missing root was recreated: %v", err)
	}
}

func TestProbeUsesExclusiveCreateAndKeepsAUserFile(t *testing.T) {
	appData, root := t.TempDir(), t.TempDir()
	for _, d := range []string{library.StagedDir, library.JournalDir} {
		must(t, os.MkdirAll(filepath.Join(root, filepath.FromSlash(d)), 0o755))
	}
	oldName, oldWrite := probeName, probeWrite
	t.Cleanup(func() { probeName, probeWrite = oldName, oldWrite })
	probeName = func() string { return "write-probe-fixed" }
	probeWrite = func(f *os.File) error { return errors.New("must not write over a user file") }
	userProbe := filepath.Join(root, filepath.FromSlash(library.StagedDir), "write-probe-fixed")
	must(t, os.WriteFile(userProbe, []byte("用户的文件"), 0o666))

	if _, err := use(t, appData, root); !errors.Is(err, ErrNotWritable) {
		t.Fatalf("Use() err = %v, want ErrNotWritable", err)
	}
	got, err := os.ReadFile(userProbe)
	if err != nil || string(got) != "用户的文件" {
		t.Errorf("the probe overwrote the user file: %q, %v", got, err)
	}
}

func TestProbeFailureBlocksBothEntries(t *testing.T) {
	appData, root := t.TempDir(), t.TempDir()
	saveConfigForTest(t, appData, Config{Root: root})
	makeUncertain(t, root)
	oldWrite := probeWrite
	t.Cleanup(func() { probeWrite = oldWrite })
	probeWrite = func(*os.File) error { return errors.New("disk write failed") }

	out, err := use(t, appData, root)
	if !errors.Is(err, ErrNotWritable) || errors.Is(err, txn.ErrRollbackFailed) {
		t.Fatalf("Use() = %+v, %v, want ErrNotWritable", out, err)
	}
	prep := Prepare(appData)
	if prep.Root != "" || prep.RolledBack {
		t.Errorf("Prepare() = %+v, want no enabled root when probe fails", prep)
	}
	// 探测失败时不能顺手动账本/暂存。
	if _, err := os.Stat(filepath.Join(root, filepath.FromSlash(library.JournalDir), "x.json")); err != nil {
		t.Errorf("journal was swept before the probe succeeded: %v", err)
	}
	if _, err := os.Stat(filepath.Join(root, filepath.FromSlash(library.StagedDir), "x-old-0")); err != nil {
		t.Errorf("staged recovery material was removed before the probe succeeded: %v", err)
	}
	if ents, _ := os.ReadDir(filepath.Join(root, filepath.FromSlash(library.StagedDir))); len(ents) != 1 {
		t.Errorf("probe left files behind or removed recovery material: %v", ents)
	}
	probeWrite = oldWrite
}

func TestLoadTreatsMissingConfigAsNotPicked(t *testing.T) {
	cfg, err := Load(t.TempDir())
	if err != nil || cfg.Root != "" || len(cfg.Pending) != 0 {
		t.Fatalf("Load() = %+v, %v, want empty, nil", cfg, err)
	}
}

func TestLoadKeepsCorruptConfigAside(t *testing.T) {
	appData := t.TempDir()
	must(t, os.WriteFile(configPath(appData), []byte(`{"root": `), 0o666))

	cfg, err := Load(appData)
	if !errors.Is(err, ErrCorrupted) || cfg.Root != "" {
		t.Fatalf("Load() = %+v, %v, want empty, ErrCorrupted", cfg, err)
	}
	if b, err := os.ReadFile(configPath(appData) + ".bak"); err != nil || string(b) != `{"root": ` {
		t.Errorf("the corrupt file was not kept: %q, %v", b, err)
	}
	if got := Prepare(appData); got.Root != "" {
		t.Errorf("Prepare() = %+v, want no root", got)
	}
}

func TestLoadAcceptsOldSingleRootConfig(t *testing.T) {
	appData := t.TempDir()
	root := `D:\旧库`
	saveConfigForTest(t, appData, Config{Root: root})
	cfg, err := Load(appData)
	if err != nil || cfg.Root != root || len(cfg.Pending) != 0 {
		t.Fatalf("Load(legacy) = %+v, %v", cfg, err)
	}
}

func TestPrepareDoesNotRecreateMissingRoot(t *testing.T) {
	appData, root := t.TempDir(), t.TempDir()
	_, err := use(t, appData, root)
	must(t, err)
	must(t, os.RemoveAll(root))

	if got := Prepare(appData); got.Root != "" {
		t.Errorf("Prepare() = %+v, want no root", got)
	}
	if _, err := os.Stat(root); !errors.Is(err, fs.ErrNotExist) {
		t.Errorf("the missing root was recreated: %v", err)
	}
	cfg, _ := Load(appData)
	if cfg.Root != root {
		t.Errorf("config root = %q, want it kept for when the drive is back", cfg.Root)
	}
	if len(cfg.Pending) != 0 {
		t.Errorf("a missing root is not a recovery entry: %v", cfg.Pending)
	}
}

func TestPrepareCleansWhatACrashLeftBehind(t *testing.T) {
	appData, root := t.TempDir(), t.TempDir()
	_, err := use(t, appData, root)
	must(t, err)
	leftovers := []string{
		library.StagedDir + "/abc-new-0",
		library.JournalDir + "/abc.json." + strings.Repeat("A", 26) + ".tmp",
		"a.md." + strings.Repeat("A", 26) + ".tmp",
		"notes/a.md." + strings.Repeat("A", 26) + ".tmp",
	}
	for _, rel := range leftovers {
		full := filepath.Join(root, filepath.FromSlash(rel))
		must(t, os.MkdirAll(filepath.Dir(full), 0o755))
		must(t, os.WriteFile(full, []byte("half"), 0o666))
	}

	if got := Prepare(appData); got.Root != root {
		t.Errorf("Prepare() = %+v, want the root", got)
	}
	for _, rel := range leftovers {
		if _, err := os.Stat(filepath.Join(root, filepath.FromSlash(rel))); !errors.Is(err, fs.ErrNotExist) {
			t.Errorf("%s survived: %v", rel, err)
		}
	}
}

func TestUseRefusesRootWithUncertainStateAndRemembersPending(t *testing.T) {
	appData, root := t.TempDir(), t.TempDir()
	makeUncertain(t, root)

	out, err := use(t, appData, root)
	if !errors.Is(err, txn.ErrRollbackFailed) || errors.Is(err, ErrNotWritable) {
		t.Fatalf("Use() = %+v, %v, want ErrRollbackFailed", out, err)
	}
	if !slices.Equal(out.Pending, []string{root}) {
		t.Errorf("Outcome.Pending = %v, want [%s]", out.Pending, root)
	}
	cfg, _ := Load(appData)
	if cfg.Root != "" || !slices.Equal(cfg.Pending, []string{root}) {
		t.Errorf("config = %+v, want empty Root and pending %s", cfg, root)
	}
	if got := Prepare(appData); got.Root != "" {
		t.Errorf("Prepare() = %+v, want no root while the state is uncertain", got)
	}

	fixUncertain(t, root)
	out, err = use(t, appData, root)
	if err != nil || !out.Recovery.RolledBack() {
		t.Fatalf("Use() after the fix = %+v, %v, want rollback success", out, err)
	}
	if got := readA(t, root); got != "A" {
		t.Errorf("restored a.md = %q, want A", got)
	}
	cfg, _ = Load(appData)
	if cfg.Root != root || len(cfg.Pending) != 0 {
		t.Errorf("config after retry = %+v, want root and no pending", cfg)
	}
	if ents, _ := os.ReadDir(filepath.Join(root, filepath.FromSlash(library.StagedDir))); len(ents) != 0 {
		t.Errorf("staged leftovers after retry: %v", ents)
	}
	if _, err := os.Stat(filepath.Join(root, filepath.FromSlash(library.JournalDir), "x.json")); !errors.Is(err, fs.ErrNotExist) {
		t.Errorf("journal survived a successful retry: %v", err)
	}
}

func readA(t *testing.T, root string) string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(root, "notes", "a.md"))
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func TestPrepareRecoversConfiguredRootAndSignalsOnce(t *testing.T) {
	appData, root := t.TempDir(), t.TempDir()
	makeUncertain(t, root)
	saveConfigForTest(t, appData, Config{Root: root})

	first := Prepare(appData)
	if first.Root != "" || first.RolledBack || len(first.Pending) != 1 {
		t.Fatalf("Prepare() = %+v, want failed recovery with pending entry", first)
	}
	fixUncertain(t, root)

	second := Prepare(appData)
	if second.Root != root || !second.RolledBack {
		t.Fatalf("Prepare() after fix = %+v, want root and rollback signal", second)
	}
	if got := readA(t, root); got != "A" {
		t.Errorf("a.md = %q, want A", got)
	}
	cfg, _ := Load(appData)
	if cfg.Root != root || len(cfg.Pending) != 0 {
		t.Errorf("config after recovery = %+v, want pending cleared", cfg)
	}
}

func TestFaultyRootStaysRetryableAfterSwitchingToAnotherLibrary(t *testing.T) {
	appData, a, b := t.TempDir(), t.TempDir(), t.TempDir()
	makeUncertain(t, a)

	if _, err := use(t, appData, a); !errors.Is(err, txn.ErrRollbackFailed) {
		t.Fatalf("Use(A) err = %v, want ErrRollbackFailed", err)
	}
	out, err := use(t, appData, b)
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(out.Pending, []string{a}) {
		t.Errorf("Use(B).Pending = %v, want [%s]", out.Pending, a)
	}
	cfg, _ := Load(appData)
	if cfg.Root != b || !slices.Equal(cfg.Pending, []string{a}) {
		t.Fatalf("config = %+v, want Root=B Pending=[A]", cfg)
	}

	// 重启：进入 B，不自动重试 A，也不让 A 抢占 Root。
	prep := Prepare(appData)
	if prep.Root != b || !slices.Equal(prep.Pending, []string{a}) {
		t.Errorf("Prepare() after switching = %+v, want Root=B Pending=[A]", prep)
	}

	fixUncertain(t, a)
	retried, err := Retry(appData, a)
	if err != nil || !retried.Recovery.RolledBack() {
		t.Fatalf("Retry(A) = %+v, %v, want rollback success", retried, err)
	}
	if got := readA(t, a); got != "A" {
		t.Errorf("A restored = %q, want A", got)
	}
	cfg, _ = Load(appData)
	if cfg.Root != b || len(cfg.Pending) != 0 {
		t.Errorf("config after retrying A = %+v, want Root=B and no pending", cfg)
	}
}

func TestTwoFaultyRootsAreBothKept(t *testing.T) {
	appData, a, b, c := t.TempDir(), t.TempDir(), t.TempDir(), t.TempDir()
	makeUncertain(t, a)
	makeUncertain(t, c)
	if _, err := use(t, appData, a); !errors.Is(err, txn.ErrRollbackFailed) {
		t.Fatal(err)
	}
	if _, err := use(t, appData, c); !errors.Is(err, txn.ErrRollbackFailed) {
		t.Fatal(err)
	}
	if _, err := use(t, appData, b); err != nil {
		t.Fatal(err)
	}
	cfg, _ := Load(appData)
	if cfg.Root != b || !slices.Equal(cfg.Pending, []string{a, c}) {
		t.Fatalf("config = %+v, want Root=B Pending=[A C]", cfg)
	}
	fixUncertain(t, a)
	fixUncertain(t, c)
	if out, err := Retry(appData, a); err != nil || !out.Recovery.RolledBack() {
		t.Fatalf("Retry(A) = %+v, %v", out, err)
	}
	cfg, _ = Load(appData)
	if !slices.Equal(cfg.Pending, []string{c}) {
		t.Errorf("Pending after A = %v, want [C]", cfg.Pending)
	}
	if out, err := Retry(appData, c); err != nil || !out.Recovery.RolledBack() {
		t.Fatalf("Retry(C) = %+v, %v", out, err)
	}
	cfg, _ = Load(appData)
	if cfg.Root != b || len(cfg.Pending) != 0 {
		t.Errorf("config after both retries = %+v", cfg)
	}
}

func TestRetryRejectsANonPendingRoot(t *testing.T) {
	appData, root := t.TempDir(), t.TempDir()
	if _, err := Retry(appData, root); !errors.Is(err, ErrNotPending) {
		t.Fatalf("Retry() err = %v, want ErrNotPending", err)
	}
}

func TestConfigSaveFailureKeepsOldRootAndPending(t *testing.T) {
	appData, a, b, c := t.TempDir(), t.TempDir(), t.TempDir(), t.TempDir()
	makeUncertain(t, a)
	if _, err := use(t, appData, a); !errors.Is(err, txn.ErrRollbackFailed) {
		t.Fatal(err)
	}
	if _, err := use(t, appData, b); err != nil {
		t.Fatal(err)
	}
	oldBefore, err := os.ReadFile(configPath(appData))
	must(t, err)

	oldSave := writeConfig
	t.Cleanup(func() { writeConfig = oldSave })
	writeConfig = func(string, []byte) error { return errors.New("disk full") }
	if _, err := use(t, appData, c); err == nil {
		t.Fatal("Use(C) must report a config write failure")
	}
	after, err := os.ReadFile(configPath(appData))
	must(t, err)
	if string(after) != string(oldBefore) {
		t.Errorf("config changed after a failed save:\n%s\nwant\n%s", after, oldBefore)
	}
	cfg, _ := Load(appData)
	if cfg.Root != b || !slices.Equal(cfg.Pending, []string{a}) {
		t.Errorf("old root or pending entry was lost: %+v", cfg)
	}
}

// 两个入口的实际恢复动作与失败都必须走同一套日志：WARN RecoverTxn，失败 ERROR。
func TestRecoveryLogsUseSharedLogic(t *testing.T) {
	oldLogger := recoveryLogger
	t.Cleanup(func() { recoveryLogger = oldLogger })
	core, logs := observer.New(zap.DebugLevel)
	recoveryLogger = func() *zap.Logger { return zap.New(core).With(zap.String("scope", "boot")) }

	appData, root := t.TempDir(), t.TempDir()
	makeUncertain(t, root)
	if _, err := use(t, appData, root); !errors.Is(err, txn.ErrRollbackFailed) {
		t.Fatal(err)
	}
	entries := logs.TakeAll()
	if len(entries) != 1 || entries[0].Level != zap.ErrorLevel || entries[0].Message != "RecoverTxn" {
		t.Fatalf("failure logs = %+v, want one ERROR RecoverTxn", entries)
	}
	if got := entries[0].ContextMap(); got["scope"] != "boot" {
		t.Errorf("scope = %v, want boot", got["scope"])
	}
	if _, ok := entries[0].ContextMap()["root"]; ok {
		t.Errorf("log leaked a root path: %v", entries[0].ContextMap())
	}

	fixUncertain(t, root)
	saveConfigForTest(t, appData, Config{Root: root, Pending: []string{root}})
	prep := Prepare(appData)
	if prep.Root != root || !prep.RolledBack {
		t.Fatalf("Prepare() = %+v, want recovered root", prep)
	}
	entries = logs.TakeAll()
	if len(entries) != 1 || entries[0].Level != zap.WarnLevel || entries[0].Message != "RecoverTxn" {
		t.Fatalf("rollback logs = %+v, want one WARN RecoverTxn", entries)
	}
	attrs := entries[0].ContextMap()
	if attrs["scope"] != "boot" || attrs["id"] != "x" {
		t.Errorf("log fields = %v, want scope=boot id=x", attrs)
	}
}

func TestJournalFileIsRecoveryFailureNotWriteFailure(t *testing.T) {
	appData, root := t.TempDir(), t.TempDir()
	must(t, os.MkdirAll(filepath.Join(root, library.AppDir), 0o755))
	journalFile := filepath.Join(root, filepath.FromSlash(library.JournalDir))
	must(t, os.WriteFile(journalFile, []byte("not a directory"), 0o666))
	stagedDir := filepath.Join(root, filepath.FromSlash(library.StagedDir))
	must(t, os.MkdirAll(stagedDir, 0o755))
	staged := filepath.Join(stagedDir, "abc-old-0")
	must(t, os.WriteFile(staged, []byte("A"), 0o666))

	out, err := use(t, appData, root)
	if !errors.Is(err, txn.ErrRollbackFailed) || errors.Is(err, ErrNotWritable) {
		t.Fatalf("Use() = %+v, %v, want ErrRollbackFailed without ErrNotWritable", out, err)
	}
	if !slices.Equal(out.Pending, []string{root}) {
		t.Errorf("Pending = %v, want [%s]", out.Pending, root)
	}
	if b, err := os.ReadFile(journalFile); err != nil || string(b) != "not a directory" {
		t.Errorf(".journal file was changed: %q, %v", b, err)
	}
	if b, err := os.ReadFile(staged); err != nil || string(b) != "A" {
		t.Errorf(".staged material was cleaned: %q, %v", b, err)
	}

	saveConfigForTest(t, appData, Config{Root: root, Pending: []string{root}})
	prep := Prepare(appData)
	if prep.Root != "" {
		t.Errorf("Prepare() = %+v, want no root on recovery failure", prep)
	}
	if b, err := os.ReadFile(journalFile); err != nil || string(b) != "not a directory" {
		t.Errorf(".journal file was changed by startup: %q, %v", b, err)
	}
}

func TestProbeCloseAndCleanupFailuresAreRecognized(t *testing.T) {
	for name, override := range map[string]func(){
		"close": func() {
			old := probeClose
			t.Cleanup(func() { probeClose = old })
			probeClose = func(f *os.File) error { _ = f.Close(); return errors.New("close failed") }
		},
		"cleanup": func() {
			old := removeProbe
			t.Cleanup(func() { removeProbe = old })
			removeProbe = func(string) error { return errors.New("cleanup failed") }
		},
	} {
		t.Run(name, func(t *testing.T) {
			oldClose, oldRemove := probeClose, removeProbe
			t.Cleanup(func() { probeClose, removeProbe = oldClose, oldRemove })
			probeClose = func(f *os.File) error { return f.Close() }
			removeProbe = os.Remove
			override()
			appData, root := t.TempDir(), t.TempDir()
			if _, err := use(t, appData, root); !errors.Is(err, ErrNotWritable) {
				t.Fatalf("Use() err = %v, want ErrNotWritable when the probe %s fails", err, name)
			}
			cfg, _ := Load(appData)
			if cfg.Root != "" {
				t.Errorf("a failed probe remembered the root: %+v", cfg)
			}
		})
	}
}

func TestRecoveryLogsCoverForwardCleanupAndNoAction(t *testing.T) {
	oldLogger := recoveryLogger
	t.Cleanup(func() { recoveryLogger = oldLogger })
	core, logs := observer.New(zap.DebugLevel)
	recoveryLogger = func() *zap.Logger { return zap.New(core).With(zap.String("scope", "boot")) }

	// 无恢复动作：不记虚假恢复。
	appData, plain := t.TempDir(), t.TempDir()
	if _, err := use(t, appData, plain); err != nil {
		t.Fatal(err)
	}
	if entries := logs.TakeAll(); len(entries) != 0 {
		t.Errorf("no-action enable logged recovery: %+v", entries)
	}

	// 前滚一份账本 + 清理无主暂存：各记一条 WARN，不算回滚。
	root := t.TempDir()
	for _, d := range []string{"notes", library.StagedDir, library.JournalDir} {
		must(t, os.MkdirAll(filepath.Join(root, filepath.FromSlash(d)), 0o755))
	}
	must(t, os.WriteFile(filepath.Join(root, "notes", "a.md"), []byte("A2"), 0o666))
	j := `{"id":"fwd","effects":[{"kind":"put","target":"notes/a.md","new":"fwd-new-0","hadOld":false,"sum":"` + txn.Sum([]byte("A2")) + `"}]}`
	must(t, os.WriteFile(filepath.Join(root, filepath.FromSlash(library.JournalDir), "fwd.json"), []byte(j), 0o666))
	must(t, os.WriteFile(filepath.Join(root, filepath.FromSlash(library.StagedDir), "orphan-new-0"), []byte("half"), 0o666))
	out, err := use(t, t.TempDir(), root)
	if err != nil || out.Recovery.RolledBack() {
		t.Fatalf("Use() = %+v, %v, want forward without rollback", out, err)
	}
	entries := logs.TakeAll()
	warns := 0
	for _, e := range entries {
		if e.Level == zap.WarnLevel && e.Message == "RecoverTxn" && e.ContextMap()["scope"] == "boot" {
			warns++
		}
	}
	if warns != 2 {
		t.Errorf("forward+cleanup logs = %+v, want 2 WARN RecoverTxn", entries)
	}
}

// 配置读不了时既不能覆盖旧配置，也不能先动库根目录。
func TestConfigReadFailureStopsUseBeforeTouchingRoot(t *testing.T) {
	appData, root := t.TempDir(), t.TempDir()
	saveConfigForTest(t, appData, Config{Root: `D:\旧库`, Pending: []string{`D:\故障库`}})
	before, err := os.ReadFile(configPath(appData))
	must(t, err)
	oldRead := readConfig
	t.Cleanup(func() { readConfig = oldRead })
	readConfig = func(string) ([]byte, error) { return nil, errors.New("read denied") }

	if _, err := use(t, appData, root); err == nil {
		t.Fatal("Use() must fail when config cannot be read")
	}
	after, err := os.ReadFile(configPath(appData))
	must(t, err)
	if string(after) != string(before) {
		t.Errorf("config changed after read failure: %q", after)
	}
	for _, d := range []string{library.AppDir} {
		if _, err := os.Stat(filepath.Join(root, d)); !errors.Is(err, fs.ErrNotExist) {
			t.Errorf("Use touched the root before config was safely loaded: %s exists", d)
		}
	}
}
