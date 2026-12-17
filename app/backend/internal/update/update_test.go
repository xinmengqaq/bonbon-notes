package update

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestWindowsVersionNames(t *testing.T) {
	cases := []struct {
		major, minor, build uint32
		want                string
	}{
		{10, 0, 26200, "Windows 11"},
		{10, 0, 22000, "Windows 11"},
		{10, 0, 19045, "Windows 10"},
		{6, 3, 9600, "Windows 8.1"},
		{6, 2, 9200, "Windows 8"},
		{6, 1, 7601, "Windows 7"},
		{6, 0, 6002, "Windows Vista"},
		{5, 1, 2600, "Windows XP"},
		{11, 2, 1, "Windows 11.2"},
	}
	for _, c := range cases {
		if got := windowsVersionName(c.major, c.minor, c.build); got != c.want {
			t.Errorf("windowsVersionName(%d,%d,%d) = %q, want %q", c.major, c.minor, c.build, got, c.want)
		}
	}
}

func TestCurrentPlatformReportsArchAndNonEmptyOS(t *testing.T) {
	got := CurrentPlatform()
	if got.OS == "" || got.Arch != runtime.GOARCH {
		t.Fatalf("CurrentPlatform() = %+v, want non-empty OS and arch %s", got, runtime.GOARCH)
	}
	if runtime.GOOS == "windows" {
		if !strings.HasPrefix(got.OS, "Windows") || !strings.Contains(got.Version, ".") {
			t.Errorf("CurrentPlatform() = %+v, want Windows name and version", got)
		}
	}
}

func writePayload(t *testing.T, body string) *httptest.Server {
	t.Helper()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(body))
	}))
	t.Cleanup(server.Close)
	return server
}

func TestDownloadPrefersMirrorAndReportsProgress(t *testing.T) {
	payload := "installer-bytes"
	mirror := writePayload(t, payload)
	var directCalls atomic.Int32
	direct := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		directCalls.Add(1)
		_, _ = w.Write([]byte("should not be used"))
	}))
	t.Cleanup(direct.Close)

	dir := t.TempDir()
	var progress []Progress
	directURL := direct.URL + "/owner/repo/releases/download/v0.2.0/tangzhi-setup-0.2.0-amd64.exe"
	result, err := Download(context.Background(), DownloadRequest{
		DirectURL:      directURL,
		MirrorPrefixes: []string{mirror.URL},
		Dir:            dir,
		FileName:       "tangzhi-setup-0.2.0-amd64.exe",
		ExpectedSize:   int64(len(payload)),
		OnProgress:     func(p Progress) { progress = append(progress, p) },
	})
	if err != nil {
		t.Fatalf("Download() error = %v", err)
	}
	if result.FileName != "tangzhi-setup-0.2.0-amd64.exe" || filepath.Base(result.Path) != result.FileName {
		t.Fatalf("Download() result = %+v", result)
	}
	data, err := os.ReadFile(result.Path)
	if err != nil || string(data) != payload {
		t.Fatalf("downloaded file = %q, %v, want %q", data, err, payload)
	}
	if directCalls.Load() != 0 {
		t.Errorf("direct URL called %d times after mirror succeeded", directCalls.Load())
	}
	if len(progress) == 0 {
		t.Fatal("no progress reported")
	}
	last := progress[len(progress)-1]
	if last.Received != int64(len(payload)) || last.Total != int64(len(payload)) || last.Source != sourceMirror {
		t.Errorf("last progress = %+v, want received/total %d from mirror", last, len(payload))
	}
}

func TestDownloadFallsBackToDirectWhenMirrorFails(t *testing.T) {
	payload := "complete-installer"
	for name, mirrorStatus := range map[string]int{
		"http error":       http.StatusBadGateway,
		"wrong size/shape": http.StatusOK,
	} {
		t.Run(name, func(t *testing.T) {
			mirror := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if mirrorStatus != http.StatusOK {
					w.WriteHeader(mirrorStatus)
					return
				}
				_, _ = w.Write([]byte("bad"))
			}))
			t.Cleanup(mirror.Close)
			direct := writePayload(t, payload)

			var progress []Progress
			result, err := Download(context.Background(), DownloadRequest{
				DirectURL:      direct.URL + "/owner/repo/releases/download/v0.2.0/installer.exe",
				MirrorPrefixes: []string{mirror.URL},
				Dir:            t.TempDir(),
				FileName:       "installer.exe",
				ExpectedSize:   int64(len(payload)),
				OnProgress:     func(p Progress) { progress = append(progress, p) },
			})
			if err != nil {
				t.Fatalf("Download() error = %v", err)
			}
			data, err := os.ReadFile(result.Path)
			if err != nil || string(data) != payload {
				t.Fatalf("downloaded file = %q, %v, want %q", data, err, payload)
			}
			if len(progress) == 0 || progress[len(progress)-1].Source != sourceDirect {
				t.Fatalf("progress = %+v, want final source %q", progress, sourceDirect)
			}
		})
	}
}

func TestDownloadCleansTemporaryFilesOnFailure(t *testing.T) {
	mirror := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "nope", http.StatusInternalServerError)
	}))
	t.Cleanup(mirror.Close)
	direct := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "nope", http.StatusServiceUnavailable)
	}))
	t.Cleanup(direct.Close)

	dir := t.TempDir()
	_, err := Download(context.Background(), DownloadRequest{
		DirectURL:      direct.URL + "/owner/repo/releases/download/v0.2.0/installer.exe",
		MirrorPrefixes: []string{mirror.URL},
		Dir:            dir,
		FileName:       "installer.exe",
	})
	if !errors.Is(err, ErrDownloadFailed) {
		t.Fatalf("Download() error = %v, want ErrDownloadFailed", err)
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 0 {
		t.Errorf("failed download left files behind: %v", entries)
	}
}

func TestDownloadDoesNotOverwriteAnExistingInstaller(t *testing.T) {
	payload := "installer"
	direct := writePayload(t, payload)
	dir := t.TempDir()
	existing := filepath.Join(dir, "installer.exe")
	if err := os.WriteFile(existing, []byte("old"), 0o666); err != nil {
		t.Fatal(err)
	}
	req := DownloadRequest{
		DirectURL: direct.URL + "/owner/repo/releases/download/v0.2.0/installer.exe",
		Dir:       dir,
		FileName:  "installer.exe",
	}
	result, err := Download(context.Background(), req)
	if err != nil {
		t.Fatalf("Download() error = %v", err)
	}
	if result.FileName != "installer (2).exe" {
		t.Errorf("FileName = %q, want installer (2).exe", result.FileName)
	}
	if got, _ := os.ReadFile(existing); string(got) != "old" {
		t.Errorf("existing file was overwritten: %q", got)
	}
	if got, _ := os.ReadFile(result.Path); string(got) != payload {
		t.Errorf("new installer content = %q, want %q", got, payload)
	}
}

func TestDownloadCancelRemovesPartialFile(t *testing.T) {
	started := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Length", "1000")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("partial"))
		if flusher, ok := w.(http.Flusher); ok {
			flusher.Flush()
		}
		close(started)
		<-r.Context().Done()
	}))
	t.Cleanup(server.Close)

	ctx, cancel := context.WithCancel(context.Background())
	dir := t.TempDir()
	done := make(chan error, 1)
	go func() {
		_, err := Download(ctx, DownloadRequest{
			DirectURL: server.URL + "/owner/repo/releases/download/v0.2.0/installer.exe",
			Dir:       dir,
			FileName:  "installer.exe",
		})
		done <- err
	}()
	select {
	case <-started:
	case <-time.After(3 * time.Second):
		t.Fatal("download did not start")
	}
	cancel()
	select {
	case err := <-done:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("Download() error = %v, want context.Canceled", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("download did not stop after cancel")
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 0 {
		t.Errorf("cancelled download left files behind: %v", entries)
	}
}

func TestDownloadRejectsInvalidTargetBeforeNetwork(t *testing.T) {
	for _, req := range []DownloadRequest{
		{},
		{DirectURL: "https://example.com/x", Dir: t.TempDir(), FileName: "../x.exe"},
		{DirectURL: "https://example.com/x", Dir: t.TempDir(), FileName: "x.exe", ExpectedSize: -1},
	} {
		if _, err := Download(context.Background(), req); !errors.Is(err, ErrDownloadFailed) {
			t.Errorf("Download(%+v) error = %v, want ErrDownloadFailed", req, err)
		}
	}
}
