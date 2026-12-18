package service

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"tangzhi/internal/update"
)

func sha256HexString(body string) string {
	sum := sha256.Sum256([]byte(body))
	return hex.EncodeToString(sum[:])
}

func updateInputForPayload(payload string) UpdateDownloadInput {
	in := validUpdateInput()
	in.Size = int64(len(payload))
	in.SHA256 = sha256HexString(payload)
	return in
}

func localUpdateDownloaderFromServer(serverURL string, size int64, digest string) func(context.Context, update.DownloadRequest) (update.Result, error) {
	return func(ctx context.Context, req update.DownloadRequest) (update.Result, error) {
		req.MirrorPrefixes = []string{serverURL}
		req.FetchRelease = func(ctx context.Context, tag string) (update.Release, error) {
			if err := ctx.Err(); err != nil {
				return update.Release{}, err
			}
			return update.Release{
				TagName: tag,
				Assets: []update.ReleaseAsset{{
					Name:               req.FileName,
					BrowserDownloadURL: req.DirectURL,
					Size:               size,
					Digest:             digest,
				}},
			}, nil
		}
		return update.Download(ctx, req)
	}
}

func localUpdateDownloader(t *testing.T, payload string) func(context.Context, update.DownloadRequest) (update.Result, error) {
	t.Helper()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(payload))
	}))
	t.Cleanup(server.Close)
	return localUpdateDownloaderFromServer(server.URL, int64(len(payload)), "sha256:"+sha256HexString(payload))
}

func resetUpdateHooks(t *testing.T) {
	t.Helper()
	oldDir, oldDownload, oldOpen := downloadsDir, downloadFile, openInstaller
	t.Cleanup(func() {
		downloadsDir, downloadFile, openInstaller = oldDir, oldDownload, oldOpen
	})
}

func TestDownloadUpdateCancelReturnsNeutralAndClearsOldInstaller(t *testing.T) {
	t.Run("request canceled before start", func(t *testing.T) {
		resetUpdateHooks(t)
		dir := t.TempDir()
		downloadsDir = func() (string, error) { return dir, nil }
		payload := "installer-payload"
		in := updateInputForPayload(payload)
		var openCalls int
		openInstaller = func(string) error {
			openCalls++
			return nil
		}
		s := New(t.TempDir())
		downloadFile = localUpdateDownloader(t, payload)
		if res := s.DownloadUpdate(context.Background(), in); !res.OK {
			t.Fatalf("setup DownloadUpdate() = %+v, want ok", res)
		}

		var downloadCalls int
		downloadFile = func(ctx context.Context, _ update.DownloadRequest) (update.Result, error) {
			downloadCalls++
			return update.Result{}, ctx.Err()
		}
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		res := s.DownloadUpdate(ctx, in)
		if !res.OK || res.Data != nil || res.Code != 0 || res.Op != "" {
			t.Fatalf("canceled DownloadUpdate() = %+v, want ok with no data", res)
		}
		if downloadCalls != 0 {
			t.Errorf("downloadFile called %d times for pre-canceled request", downloadCalls)
		}
		if openCalls != 0 {
			t.Errorf("openInstaller called %d times after cancel", openCalls)
		}
		open := s.OpenUpdateInstaller()
		if open.OK || open.Code != 5005 || open.Op != "OpenUpdateInstaller" {
			t.Errorf("OpenUpdateInstaller() after cancel = %+v, want failure 5005", open)
		}
		if openCalls != 0 {
			t.Errorf("openInstaller called %d times after canceled record", openCalls)
		}

		downloadFile = localUpdateDownloader(t, payload)
		if res := s.DownloadUpdate(context.Background(), in); !res.OK {
			t.Fatalf("DownloadUpdate() after cancel = %+v, want ok", res)
		}
		if res := s.OpenUpdateInstaller(); !res.OK || res.Op != "" {
			t.Fatalf("OpenUpdateInstaller() after restart = %+v, want ok", res)
		}
		if openCalls != 1 {
			t.Errorf("openInstaller calls = %d, want 1", openCalls)
		}
	})

	t.Run("canceled during transfer", func(t *testing.T) {
		resetUpdateHooks(t)
		dir := t.TempDir()
		downloadsDir = func() (string, error) { return dir, nil }
		started := make(chan struct{}, 1)
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Length", "1000")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte("partial"))
			if flusher, ok := w.(http.Flusher); ok {
				flusher.Flush()
			}
			select {
			case started <- struct{}{}:
			default:
			}
			<-r.Context().Done()
		}))
		t.Cleanup(server.Close)
		in := validUpdateInput()
		in.Size = 1000

		var openCalls int
		openInstaller = func(string) error {
			openCalls++
			return nil
		}
		s := New(t.TempDir())
		downloadFile = localUpdateDownloaderFromServer(server.URL, 1000, "sha256:"+strings.Repeat("a", 64))

		ctx, cancel := context.WithCancel(context.Background())
		done := make(chan Result, 1)
		go func() { done <- s.DownloadUpdate(ctx, in) }()
		select {
		case <-started:
		case <-time.After(3 * time.Second):
			t.Fatal("download did not start")
		}
		cancel()
		var res Result
		select {
		case res = <-done:
		case <-time.After(3 * time.Second):
			t.Fatal("canceled download did not return")
		}
		if !res.OK || res.Data != nil || res.Code != 0 || res.Op != "" {
			t.Fatalf("canceled DownloadUpdate() = %+v, want ok with no data", res)
		}
		if openCalls != 0 {
			t.Errorf("openInstaller called %d times after cancel", openCalls)
		}
		entries, err := os.ReadDir(dir)
		if err != nil {
			t.Fatal(err)
		}
		if len(entries) != 0 {
			t.Errorf("canceled download left files behind: %v", entries)
		}

		nextPayload := "next-installer"
		downloadFile = localUpdateDownloader(t, nextPayload)
		if res := s.DownloadUpdate(context.Background(), updateInputForPayload(nextPayload)); !res.OK {
			t.Fatalf("DownloadUpdate() after cancel = %+v, want ok", res)
		}
		if res := s.OpenUpdateInstaller(); !res.OK || res.Op != "" {
			t.Fatalf("OpenUpdateInstaller() after cancel = %+v, want ok", res)
		}
		if openCalls != 1 {
			t.Errorf("openInstaller calls = %d, want 1", openCalls)
		}
	})
}

func TestOpenUpdateInstallerRechecksCompletedFile(t *testing.T) {
	cases := []struct {
		name   string
		damage func(t *testing.T, path, payload string)
	}{
		{
			name: "same size different content",
			damage: func(t *testing.T, path, payload string) {
				t.Helper()
				replacement := strings.Repeat("x", len(payload))
				if replacement == payload {
					replacement = strings.Repeat("y", len(payload))
				}
				if err := os.WriteFile(path, []byte(replacement), 0o666); err != nil {
					t.Fatal(err)
				}
			},
		},
		{
			name: "deleted",
			damage: func(t *testing.T, path, _ string) {
				t.Helper()
				if err := os.Remove(path); err != nil {
					t.Fatal(err)
				}
			},
		},
		{
			name: "replaced with same bytes",
			damage: func(t *testing.T, path, payload string) {
				t.Helper()
				if err := os.Remove(path); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(path, []byte(payload), 0o666); err != nil {
					t.Fatal(err)
				}
			},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			resetUpdateHooks(t)
			dir := t.TempDir()
			downloadsDir = func() (string, error) { return dir, nil }
			payload := "0123456789abcdef"
			in := updateInputForPayload(payload)
			var openCalls int
			var opened []string
			openInstaller = func(path string) error {
				openCalls++
				opened = append(opened, path)
				return nil
			}
			s := New(t.TempDir())
			downloadFile = localUpdateDownloader(t, payload)
			res := s.DownloadUpdate(context.Background(), in)
			if !res.OK {
				t.Fatalf("setup DownloadUpdate() = %+v, want ok", res)
			}
			completed, ok := res.Data.(update.Result)
			if !ok || completed.Path != filepath.Join(dir, in.FileName) {
				t.Fatalf("DownloadUpdate data = %#v", res.Data)
			}
			if got := s.OpenUpdateInstaller(); !got.OK || got.Op != "" {
				t.Fatalf("OpenUpdateInstaller() = %+v, want ok", got)
			}
			if openCalls != 1 || len(opened) != 1 || opened[0] != completed.Path {
				t.Fatalf("openInstaller calls = %v, want [%s]", opened, completed.Path)
			}

			tc.damage(t, completed.Path, payload)
			broken := s.OpenUpdateInstaller()
			if broken.OK || broken.Code != 5005 || broken.Op != "OpenUpdateInstaller" {
				t.Fatalf("OpenUpdateInstaller() after damage = %+v, want failure 5005", broken)
			}
			if openCalls != 1 {
				t.Errorf("openInstaller called %d times for damaged file, want 1", openCalls)
			}
			if tc.name == "same size different content" {
				// 恢复原内容验证失败后记录已清除，不能沿用旧证据再次打开。
				if err := os.WriteFile(completed.Path, []byte(payload), 0o666); err != nil {
					t.Fatal(err)
				}
				again := s.OpenUpdateInstaller()
				if again.OK || again.Code != 5005 || again.Op != "OpenUpdateInstaller" {
					t.Fatalf("OpenUpdateInstaller() after restoring = %+v, want failure 5005", again)
				}
				if openCalls != 1 {
					t.Errorf("openInstaller called %d times after record invalidation, want 1", openCalls)
				}
			}
		})
	}
}

func TestDownloadUpdateFailureOrCancelInvalidatesOldInstaller(t *testing.T) {
	for name, cancelRequest := range map[string]bool{
		"download failure": false,
		"request canceled": true,
	} {
		t.Run(name, func(t *testing.T) {
			resetUpdateHooks(t)
			dir := t.TempDir()
			downloadsDir = func() (string, error) { return dir, nil }
			payload := "installer-payload"
			in := updateInputForPayload(payload)
			var openCalls int
			openInstaller = func(string) error {
				openCalls++
				return nil
			}
			s := New(t.TempDir())
			downloadFile = localUpdateDownloader(t, payload)
			if res := s.DownloadUpdate(context.Background(), in); !res.OK {
				t.Fatalf("setup DownloadUpdate() = %+v, want ok", res)
			}

			if cancelRequest {
				ctx, cancel := context.WithCancel(context.Background())
				cancel()
				downloadFile = func(ctx context.Context, _ update.DownloadRequest) (update.Result, error) {
					return update.Result{}, ctx.Err()
				}
				res := s.DownloadUpdate(ctx, in)
				if !res.OK || res.Data != nil || res.Code != 0 || res.Op != "" {
					t.Fatalf("canceled DownloadUpdate() = %+v, want ok with no data", res)
				}
			} else {
				downloadFile = func(context.Context, update.DownloadRequest) (update.Result, error) {
					return update.Result{}, errors.New("network down")
				}
				res := s.DownloadUpdate(context.Background(), in)
				if res.OK || res.Code != 5004 || res.Op != "DownloadUpdate" {
					t.Fatalf("failed DownloadUpdate() = %+v, want failure 5004", res)
				}
			}
			open := s.OpenUpdateInstaller()
			if open.OK || open.Code != 5005 || open.Op != "OpenUpdateInstaller" {
				t.Fatalf("OpenUpdateInstaller() after %s = %+v, want failure 5005", name, open)
			}
			if openCalls != 0 {
				t.Errorf("openInstaller called %d times for invalidated installer", openCalls)
			}

			downloadFile = localUpdateDownloader(t, payload)
			next := s.DownloadUpdate(context.Background(), in)
			if !next.OK {
				t.Fatalf("DownloadUpdate() after %s = %+v, want ok", name, next)
			}
			if res := s.OpenUpdateInstaller(); !res.OK || res.Op != "" {
				t.Fatalf("OpenUpdateInstaller() after next download = %+v, want ok", res)
			}
			if openCalls != 1 {
				t.Errorf("openInstaller calls = %d, want 1", openCalls)
			}
		})
	}
}

func TestConcurrentBusyDownloadKeepsRecordState(t *testing.T) {
	resetUpdateHooks(t)
	dir := t.TempDir()
	downloadsDir = func() (string, error) { return dir, nil }
	payload := "installer-payload"
	in := updateInputForPayload(payload)
	var openCalls int
	openInstaller = func(string) error {
		openCalls++
		return nil
	}
	s := New(t.TempDir())
	downloadFile = localUpdateDownloader(t, payload)
	first := s.DownloadUpdate(context.Background(), in)
	if !first.OK {
		t.Fatalf("setup DownloadUpdate() = %+v, want ok", first)
	}

	started := make(chan struct{})
	release := make(chan struct{})
	var releaseOnce sync.Once
	releaseNow := func() { releaseOnce.Do(func() { close(release) }) }
	t.Cleanup(releaseNow)
	downloadFile = func(context.Context, update.DownloadRequest) (update.Result, error) {
		close(started)
		<-release
		return update.Result{}, errors.New("second failed")
	}
	secondDone := make(chan Result, 1)
	go func() { secondDone <- s.DownloadUpdate(context.Background(), in) }()
	select {
	case <-started:
	case <-time.After(3 * time.Second):
		t.Fatal("second download did not start")
	}
	third := s.DownloadUpdate(context.Background(), in)
	if third.OK || third.Code != 5004 || third.Op != "DownloadUpdate" {
		t.Errorf("third DownloadUpdate = %+v, want failure 5004", third)
	}
	if open := s.OpenUpdateInstaller(); open.OK || open.Code != 5005 || open.Op != "OpenUpdateInstaller" {
		t.Errorf("OpenUpdateInstaller() while new download active = %+v, want failure 5005", open)
	}
	if openCalls != 0 {
		t.Errorf("openInstaller called %d times while new download active", openCalls)
	}
	releaseNow()
	select {
	case second := <-secondDone:
		if second.OK || second.Code != 5004 || second.Op != "DownloadUpdate" {
			t.Errorf("second DownloadUpdate = %+v, want failure 5004", second)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("second download did not finish")
	}

	downloadFile = localUpdateDownloader(t, payload)
	if next := s.DownloadUpdate(context.Background(), in); !next.OK {
		t.Fatalf("DownloadUpdate() after busy failure = %+v, want ok", next)
	}
	if open := s.OpenUpdateInstaller(); !open.OK || open.Op != "" {
		t.Fatalf("OpenUpdateInstaller() after next download = %+v, want ok", open)
	}
	if openCalls != 1 {
		t.Errorf("openInstaller calls = %d, want 1", openCalls)
	}
}

func TestDownloadUpdateCancelAfterSuccessDiscardsCompletedFile(t *testing.T) {
	resetUpdateHooks(t)
	dir := t.TempDir()
	downloadsDir = func() (string, error) { return dir, nil }
	payload := "installer-payload"
	in := updateInputForPayload(payload)
	var openCalls int
	openInstaller = func(string) error {
		openCalls++
		return nil
	}
	s := New(t.TempDir())

	realDownload := localUpdateDownloader(t, payload)
	var completedPath string
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	downloadFile = func(_ context.Context, req update.DownloadRequest) (update.Result, error) {
		// 忽略父取消把真实下载做完，再在替身返回前取消父 ctx，模拟回包时才发现已取消。
		res, err := realDownload(context.WithoutCancel(ctx), req)
		if err != nil {
			return update.Result{}, err
		}
		completedPath = res.Path
		cancel()
		return res, nil
	}
	res := s.DownloadUpdate(ctx, in)
	if !res.OK || res.Data != nil || res.Code != 0 || res.Op != "" {
		t.Fatalf("DownloadUpdate() after cancel = %+v, want ok with no data", res)
	}
	if completedPath == "" {
		t.Fatal("download fake did not return a completed path")
	}
	if _, err := os.Stat(completedPath); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("canceled completed file still exists: %v", err)
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 0 {
		t.Errorf("canceled download left files behind: %v", entries)
	}
	s.updateMu.Lock()
	last := s.lastUpdate
	s.updateMu.Unlock()
	if last.Path != "" {
		t.Errorf("lastUpdate = %+v, want empty after cancel", last)
	}
	if open := s.OpenUpdateInstaller(); open.OK || open.Code != 5005 || open.Op != "OpenUpdateInstaller" {
		t.Errorf("OpenUpdateInstaller() after cancel = %+v, want failure 5005", open)
	}
	if openCalls != 0 {
		t.Errorf("openInstaller called %d times after cancel", openCalls)
	}

	downloadFile = localUpdateDownloader(t, payload)
	if next := s.DownloadUpdate(context.Background(), in); !next.OK {
		t.Fatalf("DownloadUpdate() after cancel = %+v, want ok", next)
	}
	if open := s.OpenUpdateInstaller(); !open.OK || open.Op != "" {
		t.Fatalf("OpenUpdateInstaller() after next download = %+v, want ok", open)
	}
	if openCalls != 1 {
		t.Errorf("openInstaller calls = %d, want 1", openCalls)
	}
}

func TestDownloadUpdateCancelAfterRegisterClearsRecordAndFile(t *testing.T) {
	resetUpdateHooks(t)
	dir := t.TempDir()
	downloadsDir = func() (string, error) { return dir, nil }
	payload := "installer-payload"
	in := updateInputForPayload(payload)
	var openCalls int
	openInstaller = func(string) error {
		openCalls++
		return nil
	}
	s := New(t.TempDir())

	realDownload := localUpdateDownloader(t, payload)
	var completedPath string
	downloadFile = func(ctx context.Context, req update.DownloadRequest) (update.Result, error) {
		res, err := realDownload(ctx, req)
		if err == nil {
			completedPath = res.Path
		}
		return res, err
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	oldSync := testSync
	t.Cleanup(func() { testSync = oldSync })
	testSync = func(step string) {
		if step == "update:after-register" {
			cancel()
		}
	}
	res := s.DownloadUpdate(ctx, in)
	testSync = oldSync
	if !res.OK || res.Data != nil || res.Code != 0 || res.Op != "" {
		t.Fatalf("DownloadUpdate() after register cancel = %+v, want ok with no data", res)
	}
	if completedPath == "" {
		t.Fatal("download fake did not return a completed path")
	}
	if _, err := os.Stat(completedPath); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("registered canceled file still exists: %v", err)
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 0 {
		t.Errorf("canceled register left files behind: %v", entries)
	}
	s.updateMu.Lock()
	last := s.lastUpdate
	s.updateMu.Unlock()
	if last.Path != "" {
		t.Errorf("lastUpdate = %+v, want cleared after register cancel", last)
	}
	if open := s.OpenUpdateInstaller(); open.OK || open.Code != 5005 || open.Op != "OpenUpdateInstaller" {
		t.Errorf("OpenUpdateInstaller() after register cancel = %+v, want failure 5005", open)
	}
	if openCalls != 0 {
		t.Errorf("openInstaller called %d times after register cancel", openCalls)
	}

	downloadFile = localUpdateDownloader(t, payload)
	if next := s.DownloadUpdate(context.Background(), in); !next.OK {
		t.Fatalf("DownloadUpdate() after register cancel = %+v, want ok", next)
	}
	if open := s.OpenUpdateInstaller(); !open.OK || open.Op != "" {
		t.Fatalf("OpenUpdateInstaller() after next download = %+v, want ok", open)
	}
	if openCalls != 1 {
		t.Errorf("openInstaller calls = %d, want 1", openCalls)
	}
}
