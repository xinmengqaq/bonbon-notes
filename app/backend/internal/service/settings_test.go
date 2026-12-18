package service

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"tangzhi/internal/boot"
	"tangzhi/internal/settings"
	"tangzhi/internal/update"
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
	save := s.SaveBody(SaveInput{ID: "a", Path: "notes/甲.md", Body: "\n改\n", BaseMTime: 1, Gen: genOf(s)})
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
	if !ok || got.Theme != settings.ThemeDefault || got.CodeBlock != settings.CodeBlockCompact {
		t.Fatalf("GetSettings data = %#v, want default settings", res.Data)
	}
	if _, err := os.Stat(filepath.Join(appData, "settings.json")); !errors.Is(err, fs.ErrNotExist) {
		t.Errorf("GetSettings created a settings file: %v", err)
	}

	updated := s.UpdateSettings(SettingsInput{
		Theme:     settings.ThemeBlossom,
		CodeBlock: settings.CodeBlockFull,
	})
	if !updated.OK || updated.Op != "" {
		t.Fatalf("UpdateSettings() = %+v", updated)
	}
	next, ok := updated.Data.(settings.Settings)
	if !ok || next.Theme != settings.ThemeBlossom || next.CodeBlock != settings.CodeBlockFull {
		t.Fatalf("UpdateSettings data = %#v, want blossom + full", updated.Data)
	}
	if _, err := os.Stat(filepath.Join(appData, "settings.json")); err != nil {
		t.Errorf("settings file is not in appData: %v", err)
	}
	if _, err := os.Stat(filepath.Join(workspace, "settings.json")); !errors.Is(err, fs.ErrNotExist) {
		t.Errorf("settings file was written into the workspace: %v", err)
	}
	reloaded := New(appData).GetSettings()
	if !reloaded.OK ||
		reloaded.Data.(settings.Settings).Theme != settings.ThemeBlossom ||
		reloaded.Data.(settings.Settings).CodeBlock != settings.CodeBlockFull {
		t.Fatalf("GetSettings after reload = %+v, want blossom + full", reloaded)
	}
}

func TestUpdateSettingsRejectsInvalidThemeKeepsFile(t *testing.T) {
	appData := t.TempDir()
	s := New(appData)
	if res := s.UpdateSettings(SettingsInput{
		Theme:     settings.ThemeBlossom,
		CodeBlock: settings.CodeBlockFull,
	}); !res.OK {
		t.Fatalf("setup UpdateSettings() = %+v", res)
	}
	before, err := os.ReadFile(filepath.Join(appData, "settings.json"))
	if err != nil {
		t.Fatal(err)
	}
	for _, theme := range []string{"", "midnight", "Default"} {
		res := s.UpdateSettings(SettingsInput{Theme: theme, CodeBlock: settings.CodeBlockCompact})
		if res.OK || res.Code != 4004 || res.Op != "UpdateSettings" {
			t.Errorf("UpdateSettings(%q) = %+v, want failure 4004 UpdateSettings", theme, res)
		}
	}
	for _, mode := range []string{"", "preview", "Full"} {
		res := s.UpdateSettings(SettingsInput{Theme: settings.ThemeBlossom, CodeBlock: mode})
		if res.OK || res.Code != 4004 || res.Op != "UpdateSettings" {
			t.Errorf("UpdateSettings(codeBlock=%q) = %+v, want failure 4004 UpdateSettings", mode, res)
		}
	}
	after, err := os.ReadFile(filepath.Join(appData, "settings.json"))
	if err != nil || !slices.Equal(after, before) {
		t.Errorf("invalid update changed the file: %q, %v", after, err)
	}
	got := s.GetSettings()
	if !got.OK ||
		got.Data.(settings.Settings).Theme != settings.ThemeBlossom ||
		got.Data.(settings.Settings).CodeBlock != settings.CodeBlockFull {
		t.Errorf("GetSettings after rejected update = %+v, want blossom + full", got)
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
	if got, ok := res.Data.(settings.Settings); !ok ||
		got.Theme != settings.ThemeDefault || got.CodeBlock != settings.CodeBlockCompact {
		t.Errorf("GetSettings data = %#v, want default settings", res.Data)
	}
	unknown := `{"theme":"midnight"}`
	if err := os.WriteFile(filepath.Join(appData, "settings.json"), []byte(unknown), 0o666); err != nil {
		t.Fatal(err)
	}
	if res := s.GetSettings(); !res.OK ||
		res.Data.(settings.Settings).Theme != settings.ThemeDefault ||
		res.Data.(settings.Settings).CodeBlock != settings.CodeBlockCompact {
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

func TestPlatformInfoDetectsWindowsVersionAndArch(t *testing.T) {
	res := New(t.TempDir()).PlatformInfo()
	if !res.OK || res.Op != "" {
		t.Fatalf("PlatformInfo() = %+v, want ok", res)
	}
	info, ok := res.Data.(update.PlatformInfo)
	if !ok || info.OS == "" || info.Arch != runtime.GOARCH {
		t.Fatalf("PlatformInfo data = %#v, want OS and arch %s", res.Data, runtime.GOARCH)
	}
	if runtime.GOOS == "windows" {
		if !strings.HasPrefix(info.OS, "Windows") || !strings.Contains(info.Version, ".") {
			t.Errorf("PlatformInfo data = %+v, want Windows name and version", info)
		}
	}
}

var (
	validInstallerName = fmt.Sprintf("tangzhi-setup-0.2.0-%s.exe", runtime.GOARCH)
	validUpdateURL     = "https://github.com/xinmengqaq/bonbon-notes/releases/download/v0.2.0/" + validInstallerName
)

func validUpdateInput() UpdateDownloadInput {
	return UpdateDownloadInput{
		URL:      validUpdateURL,
		FileName: validInstallerName,
		Size:     1234,
		Version:  "0.2.0",
	}
}

func TestDownloadUpdateRejectsDisallowedTargets(t *testing.T) {
	oldDir, oldDownload := downloadsDir, downloadFile
	t.Cleanup(func() { downloadsDir, downloadFile = oldDir, oldDownload })
	downloadsDir = func() (string, error) { return t.TempDir(), nil }
	calls := 0
	downloadFile = func(context.Context, update.DownloadRequest) (update.Result, error) {
		calls++
		return update.Result{}, nil
	}
	s := New(t.TempDir())
	good := validUpdateInput()

	cases := []UpdateDownloadInput{
		{URL: "", FileName: good.FileName},
		{URL: "http://github.com/xinmengqaq/bonbon-notes/releases/download/v0.2.0/" + good.FileName, FileName: good.FileName},
		{URL: "https://gitlab.com/xinmengqaq/bonbon-notes/releases/download/v0.2.0/" + good.FileName, FileName: good.FileName},
		{URL: "https://user@github.com/xinmengqaq/bonbon-notes/releases/download/v0.2.0/" + good.FileName, FileName: good.FileName},
		{URL: "https://github.com:443/xinmengqaq/bonbon-notes/releases/download/v0.2.0/" + good.FileName, FileName: good.FileName},
		{URL: validUpdateURL + "?x=1", FileName: good.FileName},
		{URL: validUpdateURL + "#frag", FileName: good.FileName},
		{URL: "https://github.com/xinmengqaq/bonbon-notes/releases/tag/v0.2.0", FileName: good.FileName},
		{URL: "https://github.com/xinmengqaq/bonbon-notes/releases/download/v0.2.0/other.exe", FileName: good.FileName},
		{URL: validUpdateURL, FileName: "../" + good.FileName},
		{URL: validUpdateURL, FileName: "evil.exe"},
		{URL: validUpdateURL, FileName: good.FileName, Size: -1},
		{URL: validUpdateURL, FileName: good.FileName, Version: "0.3.0"},
		{URL: validUpdateURL, FileName: good.FileName, SHA256: "sha256:not-hex"},
		{URL: "https://github.com/owner/repo/releases/download/v0.2.0/" + good.FileName, FileName: good.FileName},
	}
	for _, in := range cases {
		res := s.DownloadUpdate(context.Background(), in)
		if res.OK || res.Code != 5004 || res.Op != "DownloadUpdate" {
			t.Errorf("DownloadUpdate(%+v) = %+v, want failure 5004", in, res)
		}
	}
	if calls != 0 {
		t.Errorf("downloadFile called %d times for rejected targets", calls)
	}
}

func TestDownloadUpdateTriesMirrorFirstAndReportsProgress(t *testing.T) {
	oldDir, oldDownload, oldEmit := downloadsDir, downloadFile, emitUpdateProgress
	t.Cleanup(func() {
		downloadsDir, downloadFile, emitUpdateProgress = oldDir, oldDownload, oldEmit
	})
	dir := t.TempDir()
	downloadsDir = func() (string, error) { return dir, nil }
	var progress []UpdateProgress
	emitUpdateProgress = func(p UpdateProgress) { progress = append(progress, p) }
	var got update.DownloadRequest
	downloadFile = func(_ context.Context, req update.DownloadRequest) (update.Result, error) {
		got = req
		if req.OnProgress != nil {
			req.OnProgress(update.Progress{Received: 3, Total: 10, Source: "mirror"})
		}
		return update.Result{Path: filepath.Join(req.Dir, req.FileName), FileName: req.FileName}, nil
	}
	s := New(t.TempDir())
	in := validUpdateInput()

	res := s.DownloadUpdate(context.Background(), in)
	if !res.OK || res.Op != "" {
		t.Fatalf("DownloadUpdate() = %+v, want ok", res)
	}
	data, ok := res.Data.(update.Result)
	if !ok || data.FileName != in.FileName || data.Path != filepath.Join(dir, in.FileName) {
		t.Fatalf("DownloadUpdate data = %#v", res.Data)
	}
	if got.DirectURL != in.URL || got.Dir != dir || got.FileName != in.FileName || got.ExpectedSize != in.Size ||
		got.ExpectedVersion != in.Version || got.ExpectedSHA256 != in.SHA256 {
		t.Errorf("DownloadRequest = %+v, want direct %s in %s", got, in.URL, dir)
	}
	if !slices.Equal(got.MirrorPrefixes, update.MirrorPrefixes) || len(got.MirrorPrefixes) == 0 {
		t.Errorf("mirror prefixes = %v, want %v", got.MirrorPrefixes, update.MirrorPrefixes)
	}
	wantProgress := []UpdateProgress{{Received: 3, Total: 10, Source: "mirror"}}
	if !slices.Equal(progress, wantProgress) {
		t.Errorf("progress = %+v, want %+v", progress, wantProgress)
	}
}

func TestDownloadUpdateRejectsConcurrentDownload(t *testing.T) {
	oldDir, oldDownload := downloadsDir, downloadFile
	t.Cleanup(func() { downloadsDir, downloadFile = oldDir, oldDownload })
	downloadsDir = func() (string, error) { return t.TempDir(), nil }
	started := make(chan struct{})
	release := make(chan struct{})
	downloadFile = func(context.Context, update.DownloadRequest) (update.Result, error) {
		close(started)
		<-release
		return update.Result{FileName: "installer.exe"}, nil
	}
	s := New(t.TempDir())
	in := validUpdateInput()

	firstDone := make(chan Result, 1)
	go func() { firstDone <- s.DownloadUpdate(context.Background(), in) }()
	select {
	case <-started:
	case <-time.After(3 * time.Second):
		t.Fatal("first download did not start")
	}
	second := s.DownloadUpdate(context.Background(), in)
	if second.OK || second.Code != 5004 {
		t.Errorf("second DownloadUpdate = %+v, want failure 5004", second)
	}
	close(release)
	select {
	case first := <-firstDone:
		if !first.OK {
			t.Errorf("first DownloadUpdate = %+v, want ok", first)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("first download did not finish")
	}
}

func TestDownloadUpdateFailureMapsToCodeAndKeepsInstallerClosed(t *testing.T) {
	oldDir, oldDownload := downloadsDir, downloadFile
	t.Cleanup(func() { downloadsDir, downloadFile = oldDir, oldDownload })
	downloadsDir = func() (string, error) { return t.TempDir(), nil }
	sentinel := errors.New("network down")
	downloadFile = func(context.Context, update.DownloadRequest) (update.Result, error) {
		return update.Result{}, sentinel
	}
	s := New(t.TempDir())

	res := s.DownloadUpdate(context.Background(), validUpdateInput())
	if res.OK || res.Code != 5004 || res.Op != "DownloadUpdate" {
		t.Fatalf("DownloadUpdate() = %+v, want failure 5004", res)
	}
	_, err := s.downloadUpdate(context.Background(), validUpdateInput())
	if !errors.Is(err, sentinel) {
		t.Errorf("error chain lost the underlying download failure: %v", err)
	}
	open := s.OpenUpdateInstaller()
	if open.OK || open.Code != 5005 || open.Op != "OpenUpdateInstaller" {
		t.Errorf("OpenUpdateInstaller() before download = %+v, want failure 5005", open)
	}
}

func TestOpenUpdateInstallerOpensOnlyTheLastDownloadedPath(t *testing.T) {
	oldDir, oldDownload, oldOpen := downloadsDir, downloadFile, openInstaller
	t.Cleanup(func() {
		downloadsDir, downloadFile, openInstaller = oldDir, oldDownload, oldOpen
	})
	dir := t.TempDir()
	downloadsDir = func() (string, error) { return dir, nil }
	payload := "installer-payload"
	in := updateInputForPayload(payload)
	var opened []string
	openInstaller = func(path string) error {
		opened = append(opened, path)
		return nil
	}
	s := New(t.TempDir())
	downloadFile = localUpdateDownloader(t, payload)

	if res := s.OpenUpdateInstaller(); res.OK || res.Code != 5005 {
		t.Fatalf("OpenUpdateInstaller() before download = %+v, want failure 5005", res)
	}
	res := s.DownloadUpdate(context.Background(), in)
	if !res.OK {
		t.Fatalf("setup DownloadUpdate() = %+v", res)
	}
	data, ok := res.Data.(update.Result)
	if !ok {
		t.Fatalf("DownloadUpdate data = %#v", res.Data)
	}
	if res := s.OpenUpdateInstaller(); !res.OK || res.Op != "" {
		t.Fatalf("OpenUpdateInstaller() = %+v, want ok", res)
	}
	if !slices.Equal(opened, []string{data.Path}) {
		t.Errorf("openInstaller calls = %v, want [%s]", opened, data.Path)
	}

	openInstaller = func(string) error { return errors.New("no shell") }
	res = s.OpenUpdateInstaller()
	if res.OK || res.Code != 5005 || res.Op != "OpenUpdateInstaller" {
		t.Errorf("OpenUpdateInstaller() failure = %+v, want failure 5005", res)
	}
}
