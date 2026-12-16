package service

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"tangzhi/internal/boot"
	"tangzhi/internal/settings"
)

func TestUnbindRootClearsStateKeepsPendingAndFiles(t *testing.T) {
	s, appData, active := startServiceWithPending(t)
	if len(listed(t, s)) != 1 {
		t.Fatalf("setup List() did not load the active library")
	}
	before := readFile(t, filepath.Join(active, "notes", "甲.md"))
	stateBefore := bootStateOf(t, s)
	bad := stateBefore.Pending[0]

	res := s.UnbindRoot()
	if !res.OK || res.Data != nil || res.Op != "" {
		t.Fatalf("UnbindRoot() = %+v, want ok with no data", res)
	}
	state := bootStateOf(t, s)
	if state.Root != nil {
		t.Errorf("BootState after unbind root = %v, want nil", *state.Root)
	}
	if !slices.Equal(state.Pending, stateBefore.Pending) {
		t.Errorf("pending after unbind = %v, want %v kept", state.Pending, stateBefore.Pending)
	}
	cfg, err := boot.Load(appData)
	if err != nil || cfg.Root != "" || !slices.Contains(cfg.Pending, bad) {
		t.Errorf("config after unbind = %+v, %v; want empty root and pending kept", cfg, err)
	}
	if got := readFile(t, filepath.Join(active, "notes", "甲.md")); got != before {
		t.Errorf("old workspace file changed: %q", got)
	}
	if _, err := os.Stat(filepath.Join(active, "notes")); err != nil {
		t.Errorf("old workspace directory was removed: %v", err)
	}
	if _, err := os.Stat(filepath.Join(bad, "notes", "a.md", "blocker")); err != nil {
		t.Errorf("pending workspace recovery material was touched: %v", err)
	}
	if paths := pathsSnapshot(s); len(paths) != 0 {
		t.Errorf("index survived unbind: %v", paths)
	}
	if notes := listed(t, s); len(notes) != 0 {
		t.Errorf("List after unbind = %v, want empty", notes)
	}
	save := s.SaveBody(SaveInput{ID: "a", Body: "\n改\n", BaseMTime: 1})
	if save.OK || save.Code != 1001 {
		t.Errorf("SaveBody after unbind = %+v, want 1001 no root", save)
	}
}

func TestUnbindRootReadFailureKeepsActiveRootAndPending(t *testing.T) {
	s, appData, active := startServiceWithPending(t)
	before := configBytes(t, appData)
	stateBefore := bootStateOf(t, s)

	unlock := lockConfigFile(t, appData)
	res := s.UnbindRoot()
	unlock()

	if res.OK {
		t.Fatalf("UnbindRoot() = %+v, want failure when config cannot be read", res)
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
}

func TestUnbindRootCorruptConfigKeepsActiveRootAndPending(t *testing.T) {
	s, appData, active := startServiceWithPending(t)
	stateBefore := bootStateOf(t, s)
	corrupt := `{"root": `
	path := filepath.Join(appData, "config.json")
	if err := os.WriteFile(path, []byte(corrupt), 0o666); err != nil {
		t.Fatal(err)
	}

	res := s.UnbindRoot()
	if res.OK || res.Code != 4001 {
		t.Fatalf("UnbindRoot() = %+v, want failure 4001 on corrupt config", res)
	}
	state := bootStateOf(t, s)
	if state.Root == nil || *state.Root != active {
		t.Errorf("active root = %v, want %s", state.Root, active)
	}
	if !slices.Equal(state.Pending, stateBefore.Pending) {
		t.Errorf("pending = %v, want %v kept", state.Pending, stateBefore.Pending)
	}
	if got := configBytes(t, appData); string(got) != corrupt {
		t.Errorf("corrupt config changed: %q", got)
	}
	if _, err := os.Stat(path + ".bak"); !errors.Is(err, fs.ErrNotExist) {
		t.Errorf("corrupt config was renamed: %v", err)
	}
}

func TestUnbindRootSaveFailureKeepsActiveRootAndPending(t *testing.T) {
	s, appData, active := startServiceWithPending(t)
	before := configBytes(t, appData)
	stateBefore := bootStateOf(t, s)
	makeConfigSaveFail(t, appData)

	res := s.UnbindRoot()
	if res.OK {
		t.Fatalf("UnbindRoot() = %+v, want failure when config cannot be saved", res)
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
	if notes := listed(t, s); len(notes) != 1 || notes[0].Path != "notes/甲.md" {
		t.Errorf("active library List changed: %v", notes)
	}
}

func TestGetSettingsDefaultsAndUpdatePersists(t *testing.T) {
	appData, workspace := t.TempDir(), t.TempDir()
	s := New(appData)

	res := s.GetSettings()
	if !res.OK {
		t.Fatalf("GetSettings() = %+v", res)
	}
	got, ok := res.Data.(settings.Settings)
	if !ok || got.Theme != settings.ThemeDefault {
		t.Fatalf("GetSettings data = %#v, want default theme", res.Data)
	}
	if _, err := os.Stat(filepath.Join(appData, "settings.json")); !errors.Is(err, fs.ErrNotExist) {
		t.Errorf("GetSettings created a settings file: %v", err)
	}

	updated := s.UpdateSettings(SettingsInput{Theme: settings.ThemeBlossom})
	if !updated.OK || updated.Op != "" {
		t.Fatalf("UpdateSettings() = %+v", updated)
	}
	next, ok := updated.Data.(settings.Settings)
	if !ok || next.Theme != settings.ThemeBlossom {
		t.Fatalf("UpdateSettings data = %#v, want blossom", updated.Data)
	}
	if _, err := os.Stat(filepath.Join(appData, "settings.json")); err != nil {
		t.Errorf("settings file is not in appData: %v", err)
	}
	if _, err := os.Stat(filepath.Join(workspace, "settings.json")); !errors.Is(err, fs.ErrNotExist) {
		t.Errorf("settings file was written into the workspace: %v", err)
	}
	reloaded := New(appData).GetSettings()
	if !reloaded.OK || reloaded.Data.(settings.Settings).Theme != settings.ThemeBlossom {
		t.Fatalf("GetSettings after reload = %+v, want blossom", reloaded)
	}
}

func TestUpdateSettingsRejectsInvalidThemeKeepsFile(t *testing.T) {
	appData := t.TempDir()
	s := New(appData)
	if res := s.UpdateSettings(SettingsInput{Theme: settings.ThemeBlossom}); !res.OK {
		t.Fatalf("setup UpdateSettings() = %+v", res)
	}
	before, err := os.ReadFile(filepath.Join(appData, "settings.json"))
	if err != nil {
		t.Fatal(err)
	}
	for _, theme := range []string{"", "midnight", "Default"} {
		res := s.UpdateSettings(SettingsInput{Theme: theme})
		if res.OK || res.Code != 4004 || res.Op != "UpdateSettings" {
			t.Errorf("UpdateSettings(%q) = %+v, want failure 4004 UpdateSettings", theme, res)
		}
	}
	after, err := os.ReadFile(filepath.Join(appData, "settings.json"))
	if err != nil || !slices.Equal(after, before) {
		t.Errorf("invalid update changed the file: %q, %v", after, err)
	}
	got := s.GetSettings()
	if !got.OK || got.Data.(settings.Settings).Theme != settings.ThemeBlossom {
		t.Errorf("GetSettings after rejected update = %+v, want blossom", got)
	}
}

func TestCorruptSettingsFallsBackWithoutBlockingStartup(t *testing.T) {
	appData, root := t.TempDir(), t.TempDir()
	writeConfigRoot(t, appData, root)
	if err := os.WriteFile(filepath.Join(appData, "settings.json"), []byte(`{"theme":`), 0o666); err != nil {
		t.Fatal(err)
	}
	s := startService(t, appData)

	state := bootStateOf(t, s)
	if state.Root == nil || *state.Root != root {
		t.Errorf("BootState with corrupt settings = %+v, want root %s", state, root)
	}
	res := s.GetSettings()
	if !res.OK {
		t.Fatalf("GetSettings() = %+v, want default fallback", res)
	}
	if got, ok := res.Data.(settings.Settings); !ok || got.Theme != settings.ThemeDefault {
		t.Errorf("GetSettings data = %#v, want default theme", res.Data)
	}
	unknown := `{"theme":"midnight"}`
	if err := os.WriteFile(filepath.Join(appData, "settings.json"), []byte(unknown), 0o666); err != nil {
		t.Fatal(err)
	}
	if res := s.GetSettings(); !res.OK || res.Data.(settings.Settings).Theme != settings.ThemeDefault {
		t.Errorf("GetSettings with unknown theme = %+v, want default", res)
	}
}

func TestOpenExternalAllowsGitHubLinks(t *testing.T) {
	old := openExternal
	t.Cleanup(func() { openExternal = old })
	var calls []string
	openExternal = func(url string) error {
		calls = append(calls, url)
		return nil
	}
	s := New(t.TempDir())

	for _, link := range []string{
		"https://github.com/owner/repo",
		"https://github.com/owner/repo/releases/tag/v1.0.0",
	} {
		calls = nil
		res := s.OpenExternal(link)
		if !res.OK || res.Data != nil || res.Op != "" {
			t.Fatalf("OpenExternal(%q) = %+v, want ok with no data", link, res)
		}
		if !slices.Equal(calls, []string{link}) {
			t.Errorf("openExternal calls = %v, want [%s]", calls, link)
		}
	}
}

func TestOpenExternalRejectsDisallowedLinks(t *testing.T) {
	old := openExternal
	t.Cleanup(func() { openExternal = old })
	calls := 0
	openExternal = func(string) error {
		calls++
		return nil
	}
	s := New(t.TempDir())

	for _, link := range []string{
		"",
		"not a url",
		"http://github.com/owner/repo",
		"https://other.example/owner/repo",
		"https://github.com.evil.example/owner/repo",
		"https://github.com@evil.example/owner/repo",
		"https://user@github.com/owner/repo",
		"https://github.com:443/owner/repo",
		"javascript:alert(1)",
		"file:///C:/notes/a.md",
		"//github.com/owner/repo",
		"https://github.com/owner/repo ",
	} {
		res := s.OpenExternal(link)
		if res.OK || res.Code != 5003 || res.Op != "OpenExternal" {
			t.Errorf("OpenExternal(%q) = %+v, want failure 5003 OpenExternal", link, res)
		}
	}
	if calls != 0 {
		t.Errorf("openExternal called %d times for rejected links", calls)
	}
}

func TestOpenExternalPropagatesOpenFailure(t *testing.T) {
	old := openExternal
	t.Cleanup(func() { openExternal = old })
	sentinel := errors.New("browser missing")
	calls := 0
	openExternal = func(string) error {
		calls++
		return sentinel
	}
	s := New(t.TempDir())

	res := s.OpenExternal("https://github.com/owner/repo")
	if res.OK || res.Code != 5003 || res.Op != "OpenExternal" {
		t.Fatalf("OpenExternal() = %+v, want failure 5003", res)
	}
	if calls != 1 {
		t.Errorf("openExternal calls = %d, want 1", calls)
	}
	_, err := s.openExternalLink("https://github.com/owner/repo")
	if !errors.Is(err, sentinel) {
		t.Errorf("error chain lost the underlying failure: %v", err)
	}
}
