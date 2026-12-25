package update

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

const (
	testVersion = "0.2.0"
	testTag     = "v0.2.0"
)

func TestMain(m *testing.M) {
	old := httpClient
	base := old.Transport
	if base == nil {
		base = http.DefaultTransport
	}
	// 测试禁止真实联网：只允许回环地址；需要访问官方 GitHub 地址的用例通过重定向改到本地 httptest。
	httpClient = &http.Client{
		Timeout: old.Timeout,
		Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			host := r.URL.Hostname()
			if r.URL.Scheme == "http" && (host == "127.0.0.1" || host == "localhost" || host == "::1") {
				return base.RoundTrip(r)
			}
			return nil, fmt.Errorf("update tests forbid external request to %s", host)
		}),
	}
	os.Exit(m.Run())
}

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

func testInstallerName(arch string) string {
	return fmt.Sprintf("tangzhi-setup-%s-%s.exe", testVersion, arch)
}

func testDirectURL() string {
	return fmt.Sprintf("https://github.com/xinmengqaq/bonbon-notes/releases/download/%s/%s", testTag, testInstallerName(runtime.GOARCH))
}

func otherArch() string {
	if runtime.GOARCH == "arm64" {
		return "amd64"
	}
	return "arm64"
}

func sha256Hex(body string) string {
	sum := sha256.Sum256([]byte(body))
	return hex.EncodeToString(sum[:])
}

func fixedRelease(directURL, fileName string, size int64, digest string) ReleaseFetcher {
	return func(ctx context.Context, tag string) (Release, error) {
		if err := ctx.Err(); err != nil {
			return Release{}, err
		}
		if tag != testTag {
			return Release{}, fmt.Errorf("unexpected tag %q", tag)
		}
		return Release{
			TagName: testTag,
			Assets: []ReleaseAsset{{
				Name:               fileName,
				BrowserDownloadURL: directURL,
				Size:               size,
				Digest:             digest,
			}},
		}, nil
	}
}

func redirectGitHubTo(t *testing.T, raw string) {
	t.Helper()
	target, err := url.Parse(raw)
	if err != nil {
		t.Fatal(err)
	}
	old := httpClient
	base := old.Transport
	if base == nil {
		base = http.DefaultTransport
	}
	httpClient = &http.Client{
		Timeout: old.Timeout,
		Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			if r.URL.Host == "github.com" {
				clone := r.Clone(r.Context())
				u := *r.URL
				u.Scheme = target.Scheme
				u.Host = target.Host
				clone.URL = &u
				return base.RoundTrip(clone)
			}
			return base.RoundTrip(r)
		}),
	}
	t.Cleanup(func() { httpClient = old })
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
	fileName := testInstallerName(runtime.GOARCH)
	directURL := testDirectURL()
	mirror := writePayload(t, payload)
	var directCalls atomic.Int32
	direct := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		directCalls.Add(1)
		_, _ = w.Write([]byte("should not be used"))
	}))
	t.Cleanup(direct.Close)
	redirectGitHubTo(t, direct.URL)
	setProbeLatencies(t, map[string]time.Duration{
		mirror.URL + "/" + directURL: time.Millisecond,
		directURL:                    time.Second,
	})

	dir := t.TempDir()
	var progress []Progress
	result, err := Download(context.Background(), DownloadRequest{
		DirectURL:       directURL,
		MirrorPrefixes:  []string{mirror.URL},
		Dir:             dir,
		FileName:        fileName,
		ExpectedSize:    int64(len(payload)),
		ExpectedVersion: testVersion,
		FetchRelease:    fixedRelease(directURL, fileName, int64(len(payload)), "sha256:"+sha256Hex(payload)),
		OnProgress:      func(p Progress) { progress = append(progress, p) },
	})
	if err != nil {
		t.Fatalf("Download() error = %v", err)
	}
	if result.FileName != fileName || filepath.Base(result.Path) != result.FileName {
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
	fileName := testInstallerName(runtime.GOARCH)
	directURL := testDirectURL()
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
			redirectGitHubTo(t, direct.URL)
			setProbeLatencies(t, map[string]time.Duration{
				mirror.URL + "/" + directURL: time.Millisecond,
				directURL:                    time.Second,
			})

			var progress []Progress
			result, err := Download(context.Background(), DownloadRequest{
				DirectURL:       directURL,
				MirrorPrefixes:  []string{mirror.URL},
				Dir:             t.TempDir(),
				FileName:        fileName,
				ExpectedSize:    int64(len(payload)),
				ExpectedVersion: testVersion,
				FetchRelease:    fixedRelease(directURL, fileName, int64(len(payload)), "sha256:"+sha256Hex(payload)),
				OnProgress:      func(p Progress) { progress = append(progress, p) },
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
	payload := "installer-payload"
	fileName := testInstallerName(runtime.GOARCH)
	directURL := testDirectURL()
	mirror := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "nope", http.StatusInternalServerError)
	}))
	t.Cleanup(mirror.Close)
	direct := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "nope", http.StatusServiceUnavailable)
	}))
	t.Cleanup(direct.Close)
	redirectGitHubTo(t, direct.URL)

	dir := t.TempDir()
	_, err := Download(context.Background(), DownloadRequest{
		DirectURL:       directURL,
		MirrorPrefixes:  []string{mirror.URL},
		Dir:             dir,
		FileName:        fileName,
		ExpectedVersion: testVersion,
		FetchRelease:    fixedRelease(directURL, fileName, int64(len(payload)), "sha256:"+sha256Hex(payload)),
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
	fileName := testInstallerName(runtime.GOARCH)
	directURL := testDirectURL()
	direct := writePayload(t, payload)
	redirectGitHubTo(t, direct.URL)
	dir := t.TempDir()
	existing := filepath.Join(dir, fileName)
	if err := os.WriteFile(existing, []byte("old"), 0o666); err != nil {
		t.Fatal(err)
	}
	req := DownloadRequest{
		DirectURL:       directURL,
		Dir:             dir,
		FileName:        fileName,
		ExpectedVersion: testVersion,
		FetchRelease:    fixedRelease(directURL, fileName, int64(len(payload)), "sha256:"+sha256Hex(payload)),
	}
	result, err := Download(context.Background(), req)
	if err != nil {
		t.Fatalf("Download() error = %v", err)
	}
	wantName := fmt.Sprintf("%s (2)%s", strings.TrimSuffix(fileName, filepath.Ext(fileName)), filepath.Ext(fileName))
	if result.FileName != wantName || result.Path != filepath.Join(dir, wantName) {
		t.Errorf("Download() result = %+v, want %s", result, wantName)
	}
	if got, _ := os.ReadFile(existing); string(got) != "old" {
		t.Errorf("existing file was overwritten: %q", got)
	}
	if got, _ := os.ReadFile(result.Path); string(got) != payload {
		t.Errorf("new installer content = %q, want %q", got, payload)
	}
}

func TestDownloadDoesNotOverwriteSentinelAppearingBeforePlacement(t *testing.T) {
	payload := "installer"
	fileName := testInstallerName(runtime.GOARCH)
	directURL := testDirectURL()
	direct := writePayload(t, payload)
	redirectGitHubTo(t, direct.URL)
	dir := t.TempDir()

	oldPlace := placeNew
	t.Cleanup(func() { placeNew = oldPlace })
	var calls int
	sentinel := filepath.Join(dir, fileName)
	placeNew = func(src, dst string) error {
		calls++
		if calls == 1 {
			// 模拟候选名已确定后、落位前出现同名用户文件。
			if err := os.WriteFile(dst, []byte("user-file"), 0o666); err != nil {
				return err
			}
		}
		return oldPlace(src, dst)
	}

	result, err := Download(context.Background(), DownloadRequest{
		DirectURL:       directURL,
		Dir:             dir,
		FileName:        fileName,
		ExpectedVersion: testVersion,
		FetchRelease:    fixedRelease(directURL, fileName, int64(len(payload)), "sha256:"+sha256Hex(payload)),
	})
	if err != nil {
		t.Fatalf("Download() error = %v", err)
	}
	if calls != 2 {
		t.Fatalf("placeNew calls = %d, want 2", calls)
	}
	wantName := fmt.Sprintf("%s (2)%s", strings.TrimSuffix(fileName, filepath.Ext(fileName)), filepath.Ext(fileName))
	if result.FileName != wantName || result.Path != filepath.Join(dir, wantName) {
		t.Errorf("Download() result = %+v, want actual path %s", result, wantName)
	}
	if got, err := os.ReadFile(sentinel); err != nil || string(got) != "user-file" {
		t.Errorf("sentinel = %q, %v; want original bytes kept", got, err)
	}
	if got, err := os.ReadFile(result.Path); err != nil || string(got) != payload {
		t.Errorf("placed content = %q, %v; want %q", got, err, payload)
	}
}

func TestDownloadStopsWhenPlacementFails(t *testing.T) {
	payload := "installer-payload"
	fileName := testInstallerName(runtime.GOARCH)
	directURL := testDirectURL()
	for name, placeErr := range map[string]error{
		"permission": fs.ErrPermission,
		"disk full":  syscall.ENOSPC,
	} {
		t.Run(name, func(t *testing.T) {
			direct := writePayload(t, payload)
			redirectGitHubTo(t, direct.URL)
			dir := t.TempDir()

			oldPlace := placeNew
			t.Cleanup(func() { placeNew = oldPlace })
			var calls atomic.Int32
			placeNew = func(src, dst string) error {
				calls.Add(1)
				return &os.LinkError{Op: "rename", Old: src, New: dst, Err: placeErr}
			}

			_, err := Download(context.Background(), DownloadRequest{
				DirectURL:       directURL,
				Dir:             dir,
				FileName:        fileName,
				ExpectedVersion: testVersion,
				FetchRelease:    fixedRelease(directURL, fileName, int64(len(payload)), "sha256:"+sha256Hex(payload)),
			})
			if !errors.Is(err, ErrDownloadFailed) {
				t.Fatalf("Download() error = %v, want ErrDownloadFailed", err)
			}
			if calls.Load() != 1 {
				t.Errorf("placeNew calls = %d, want 1 (must not retry other names)", calls.Load())
			}
			entries, err := os.ReadDir(dir)
			if err != nil {
				t.Fatal(err)
			}
			if len(entries) != 0 {
				t.Errorf("failed placement left files behind: %v", entries)
			}
		})
	}
}

func TestDownloadCancelRemovesPartialFile(t *testing.T) {
	fileName := testInstallerName(runtime.GOARCH)
	directURL := testDirectURL()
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
	redirectGitHubTo(t, server.URL)

	ctx, cancel := context.WithCancel(context.Background())
	dir := t.TempDir()
	done := make(chan error, 1)
	go func() {
		_, err := Download(ctx, DownloadRequest{
			DirectURL:       directURL,
			Dir:             dir,
			FileName:        fileName,
			ExpectedVersion: testVersion,
			FetchRelease:    fixedRelease(directURL, fileName, 1000, "sha256:"+strings.Repeat("a", 64)),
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

func TestDownloadCanceledBeforeStartDoesNotFetchOrPlace(t *testing.T) {
	fileName := testInstallerName(runtime.GOARCH)
	directURL := testDirectURL()
	var fetchCalls atomic.Int32
	fetcher := func(ctx context.Context, tag string) (Release, error) {
		fetchCalls.Add(1)
		return fixedRelease(directURL, fileName, 10, "sha256:"+strings.Repeat("a", 64))(ctx, tag)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	dir := t.TempDir()
	_, err := Download(ctx, DownloadRequest{
		DirectURL:       directURL,
		Dir:             dir,
		FileName:        fileName,
		ExpectedSize:    10,
		ExpectedVersion: testVersion,
		FetchRelease:    fetcher,
	})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("Download() error = %v, want context.Canceled", err)
	}
	if fetchCalls.Load() != 0 {
		t.Errorf("metadata fetched %d times for pre-canceled request", fetchCalls.Load())
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 0 {
		t.Errorf("pre-canceled download left files behind: %v", entries)
	}
}

func TestDownloadRejectsInvalidTargetBeforeNetwork(t *testing.T) {
	fileName := testInstallerName(runtime.GOARCH)
	directURL := testDirectURL()
	dir := t.TempDir()
	var fetchCalls atomic.Int32
	fetcher := func(ctx context.Context, tag string) (Release, error) {
		fetchCalls.Add(1)
		return Release{}, errors.New("should not fetch")
	}
	cases := []DownloadRequest{
		{},
		{DirectURL: "https://example.com/x", Dir: dir, FileName: "../x.exe"},
		{DirectURL: "https://example.com/x", Dir: dir, FileName: "x.exe", ExpectedSize: -1},
		{DirectURL: strings.Replace(directURL, "https://", "http://", 1), Dir: dir, FileName: fileName, FetchRelease: fetcher},
		{DirectURL: strings.Replace(directURL, "github.com", "gitlab.com", 1), Dir: dir, FileName: fileName, FetchRelease: fetcher},
		{DirectURL: directURL + "?x=1", Dir: dir, FileName: fileName, FetchRelease: fetcher},
		{DirectURL: directURL + "#frag", Dir: dir, FileName: fileName, FetchRelease: fetcher},
		{DirectURL: strings.Replace(directURL, "/releases/download/", "/releases/tag/", 1), Dir: dir, FileName: fileName, FetchRelease: fetcher},
		{DirectURL: directURL, Dir: dir, FileName: fileName, ExpectedSize: -1, FetchRelease: fetcher},
		{DirectURL: directURL, Dir: dir, FileName: "other.exe", FetchRelease: fetcher},
	}
	for _, req := range cases {
		if _, err := Download(context.Background(), req); !errors.Is(err, ErrDownloadFailed) {
			t.Errorf("Download(%+v) error = %v, want ErrDownloadFailed", req, err)
		}
	}
	if fetchCalls.Load() != 0 {
		t.Errorf("metadata fetched %d times for invalid targets", fetchCalls.Load())
	}
}

func TestDownloadRejectsUntrustedTargets(t *testing.T) {
	payload := "installer-payload"
	fileName := testInstallerName(runtime.GOARCH)
	directURL := testDirectURL()
	var fetchCalls atomic.Int32
	fetch := func(ctx context.Context, tag string) (Release, error) {
		fetchCalls.Add(1)
		return fixedRelease(directURL, fileName, int64(len(payload)), "sha256:"+sha256Hex(payload))(ctx, tag)
	}
	valid := func() DownloadRequest {
		return DownloadRequest{
			DirectURL:       directURL,
			Dir:             t.TempDir(),
			FileName:        fileName,
			ExpectedSize:    int64(len(payload)),
			ExpectedVersion: testVersion,
			FetchRelease:    fetch,
		}
	}
	badArchName := testInstallerName(otherArch())
	cases := []struct {
		name string
		req  DownloadRequest
	}{
		{
			name: "arch mismatch",
			req: func() DownloadRequest {
				r := valid()
				r.DirectURL = strings.Replace(directURL, fileName, badArchName, 1)
				r.FileName = badArchName
				return r
			}(),
		},
		{
			name: "version mismatch",
			req: func() DownloadRequest {
				r := valid()
				r.ExpectedVersion = "0.3.0"
				return r
			}(),
		},
		{
			name: "version invalid",
			req: func() DownloadRequest {
				r := valid()
				r.ExpectedVersion = "bad version"
				return r
			}(),
		},
		{
			name: "file name mismatch",
			req: func() DownloadRequest {
				r := valid()
				r.FileName = "evil.exe"
				return r
			}(),
		},
		{
			name: "url mismatch",
			req: func() DownloadRequest {
				r := valid()
				r.DirectURL = strings.Replace(directURL, "/v0.2.0/", "/v0.3.0/", 1)
				return r
			}(),
		},
		{
			name: "sha256 invalid",
			req: func() DownloadRequest {
				r := valid()
				r.ExpectedSHA256 = "sha256:xyz"
				return r
			}(),
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			before := fetchCalls.Load()
			_, err := Download(context.Background(), tc.req)
			if !errors.Is(err, ErrDownloadFailed) {
				t.Fatalf("Download() error = %v, want ErrDownloadFailed", err)
			}
			if fetchCalls.Load() != before {
				t.Errorf("metadata fetched for rejected target")
			}
		})
	}
}

func TestDownloadRejectsWhenTrustedMetadataDisagrees(t *testing.T) {
	payload := "installer-payload"
	fileName := testInstallerName(runtime.GOARCH)
	directURL := testDirectURL()
	digest := "sha256:" + sha256Hex(payload)
	size := int64(len(payload))
	direct := writePayload(t, payload)
	redirectGitHubTo(t, direct.URL)

	releaseWith := func(mod func(*Release)) ReleaseFetcher {
		return func(ctx context.Context, tag string) (Release, error) {
			r := Release{
				TagName: testTag,
				Assets: []ReleaseAsset{{
					Name:               fileName,
					BrowserDownloadURL: directURL,
					Size:               size,
					Digest:             digest,
				}},
			}
			mod(&r)
			return r, nil
		}
	}
	cases := []struct {
		name   string
		fetch  ReleaseFetcher
		mutate func(*DownloadRequest)
	}{
		{
			name: "metadata query fails",
			fetch: func(context.Context, string) (Release, error) {
				return Release{}, errors.New("upstream down")
			},
		},
		{
			name:  "metadata tag mismatch",
			fetch: releaseWith(func(r *Release) { r.TagName = "v0.3.0" }),
		},
		{
			name:  "metadata url mismatch",
			fetch: releaseWith(func(r *Release) { r.Assets[0].BrowserDownloadURL = "https://example.com/evil.exe" }),
		},
		{
			name:  "metadata asset missing",
			fetch: releaseWith(func(r *Release) { r.Assets = nil }),
		},
		{
			name:  "metadata size invalid",
			fetch: releaseWith(func(r *Release) { r.Assets[0].Size = 0 }),
		},
		{
			name:  "page size mismatch",
			fetch: releaseWith(func(*Release) {}),
			mutate: func(r *DownloadRequest) {
				r.ExpectedSize = size + 1
			},
		},
		{
			name:  "page digest mismatch",
			fetch: releaseWith(func(*Release) {}),
			mutate: func(r *DownloadRequest) {
				r.ExpectedSHA256 = sha256Hex("other")
			},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			req := DownloadRequest{
				DirectURL:       directURL,
				Dir:             t.TempDir(),
				FileName:        fileName,
				ExpectedSize:    size,
				ExpectedVersion: testVersion,
				FetchRelease:    tc.fetch,
			}
			if tc.mutate != nil {
				tc.mutate(&req)
			}
			_, err := Download(context.Background(), req)
			if !errors.Is(err, ErrDownloadFailed) {
				t.Fatalf("Download() error = %v, want ErrDownloadFailed", err)
			}
			entries, err := os.ReadDir(req.Dir)
			if err != nil {
				t.Fatal(err)
			}
			if len(entries) != 0 {
				t.Errorf("rejected metadata left files behind: %v", entries)
			}
		})
	}
}

func TestDownloadRejectsDigestMismatchSameLengthWithoutPlacing(t *testing.T) {
	payload := "installer-bytes"
	bad := strings.Repeat("x", len(payload))
	fileName := testInstallerName(runtime.GOARCH)
	directURL := testDirectURL()
	mirror := writePayload(t, bad)
	direct := writePayload(t, bad)
	redirectGitHubTo(t, direct.URL)

	dir := t.TempDir()
	_, err := Download(context.Background(), DownloadRequest{
		DirectURL:       directURL,
		MirrorPrefixes:  []string{mirror.URL},
		Dir:             dir,
		FileName:        fileName,
		ExpectedSize:    int64(len(payload)),
		ExpectedVersion: testVersion,
		FetchRelease:    fixedRelease(directURL, fileName, int64(len(payload)), "sha256:"+sha256Hex(payload)),
	})
	if !errors.Is(err, ErrDownloadFailed) {
		t.Fatalf("Download() error = %v, want ErrDownloadFailed", err)
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 0 {
		t.Errorf("digest mismatch left files behind: %v", entries)
	}
}

func TestDownloadFallsBackWhenMirrorDigestMismatches(t *testing.T) {
	payload := "installer-bytes"
	fileName := testInstallerName(runtime.GOARCH)
	directURL := testDirectURL()
	var mirrorCalls atomic.Int32
	mirror := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mirrorCalls.Add(1)
		_, _ = w.Write([]byte(strings.Repeat("x", len(payload))))
	}))
	t.Cleanup(mirror.Close)
	var directCalls atomic.Int32
	direct := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		directCalls.Add(1)
		_, _ = w.Write([]byte(payload))
	}))
	t.Cleanup(direct.Close)
	redirectGitHubTo(t, direct.URL)
	setProbeLatencies(t, map[string]time.Duration{
		mirror.URL + "/" + directURL: time.Millisecond,
		directURL:                    time.Second,
	})

	var progress []Progress
	result, err := Download(context.Background(), DownloadRequest{
		DirectURL:       directURL,
		MirrorPrefixes:  []string{mirror.URL},
		Dir:             t.TempDir(),
		FileName:        fileName,
		ExpectedSize:    int64(len(payload)),
		ExpectedVersion: testVersion,
		FetchRelease:    fixedRelease(directURL, fileName, int64(len(payload)), "sha256:"+sha256Hex(payload)),
		OnProgress:      func(p Progress) { progress = append(progress, p) },
	})
	if err != nil {
		t.Fatalf("Download() error = %v", err)
	}
	if mirrorCalls.Load() != 1 || directCalls.Load() != 1 {
		t.Errorf("calls mirror=%d direct=%d, want 1 and 1", mirrorCalls.Load(), directCalls.Load())
	}
	if data, err := os.ReadFile(result.Path); err != nil || string(data) != payload {
		t.Fatalf("downloaded file = %q, %v, want %q", data, err, payload)
	}
	if len(progress) == 0 || progress[len(progress)-1].Source != sourceDirect {
		t.Errorf("progress = %+v, want final source direct", progress)
	}
}

func TestDownloadDisablesMirrorsWithoutTrustedDigest(t *testing.T) {
	payload := "direct-only-payload"
	fileName := testInstallerName(runtime.GOARCH)
	directURL := testDirectURL()
	for name, metadataDigest := range map[string]string{
		"metadata digest missing": "",
		"metadata digest invalid": "sha256:not-hex",
	} {
		t.Run(name, func(t *testing.T) {
			var mirrorCalls atomic.Int32
			mirror := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				mirrorCalls.Add(1)
				_, _ = w.Write([]byte(payload))
			}))
			t.Cleanup(mirror.Close)
			var directCalls atomic.Int32
			direct := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				directCalls.Add(1)
				_, _ = w.Write([]byte(payload))
			}))
			t.Cleanup(direct.Close)
			redirectGitHubTo(t, direct.URL)

			var progress []Progress
			result, err := Download(context.Background(), DownloadRequest{
				DirectURL:       directURL,
				MirrorPrefixes:  []string{mirror.URL},
				Dir:             t.TempDir(),
				FileName:        fileName,
				ExpectedSize:    int64(len(payload)),
				ExpectedVersion: testVersion,
				ExpectedSHA256:  sha256Hex(payload),
				FetchRelease:    fixedRelease(directURL, fileName, int64(len(payload)), metadataDigest),
				OnProgress:      func(p Progress) { progress = append(progress, p) },
			})
			if err != nil {
				t.Fatalf("Download() error = %v", err)
			}
			if mirrorCalls.Load() != 0 {
				t.Errorf("mirror called %d times without trusted digest", mirrorCalls.Load())
			}
			if directCalls.Load() != 1 {
				t.Errorf("direct called %d times, want 1", directCalls.Load())
			}
			if data, err := os.ReadFile(result.Path); err != nil || string(data) != payload {
				t.Fatalf("downloaded file = %q, %v, want %q", data, err, payload)
			}
			if len(progress) == 0 || progress[len(progress)-1].Source != sourceDirect {
				t.Errorf("progress = %+v, want final source direct", progress)
			}
		})
	}
}

func TestDownloadFallsBackToDirectWhenMirrorTimesOut(t *testing.T) {
	payload := "installer-payload"
	fileName := testInstallerName(runtime.GOARCH)
	directURL := testDirectURL()
	var mirrorCalls atomic.Int32
	mirror := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mirrorCalls.Add(1)
		<-r.Context().Done()
	}))
	t.Cleanup(mirror.Close)
	direct := writePayload(t, payload)
	redirectGitHubTo(t, direct.URL)
	setProbeLatencies(t, map[string]time.Duration{
		mirror.URL + "/" + directURL: time.Millisecond,
		directURL:                    time.Second,
	})

	oldTimeout := mirrorAttemptTimeout
	mirrorAttemptTimeout = 50 * time.Millisecond
	t.Cleanup(func() { mirrorAttemptTimeout = oldTimeout })

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	var progress []Progress
	result, err := Download(ctx, DownloadRequest{
		DirectURL:       directURL,
		MirrorPrefixes:  []string{mirror.URL},
		Dir:             t.TempDir(),
		FileName:        fileName,
		ExpectedSize:    int64(len(payload)),
		ExpectedVersion: testVersion,
		FetchRelease:    fixedRelease(directURL, fileName, int64(len(payload)), "sha256:"+sha256Hex(payload)),
		OnProgress:      func(p Progress) { progress = append(progress, p) },
	})
	if err != nil {
		t.Fatalf("Download() error = %v", err)
	}
	if mirrorCalls.Load() != 1 {
		t.Errorf("mirror calls = %d, want 1", mirrorCalls.Load())
	}
	if data, err := os.ReadFile(result.Path); err != nil || string(data) != payload {
		t.Fatalf("downloaded file = %q, %v, want %q", data, err, payload)
	}
	if len(progress) == 0 || progress[len(progress)-1].Source != sourceDirect {
		t.Errorf("progress = %+v, want final source direct", progress)
	}
}

func TestFetchReleaseMetadataUsesOfficialEndpointAndHonorsContext(t *testing.T) {
	fileName := testInstallerName(runtime.GOARCH)
	directURL := testDirectURL()
	old := httpClient
	t.Cleanup(func() { httpClient = old })
	var gotURL, gotAccept string
	httpClient = &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		gotURL = r.URL.String()
		gotAccept = r.Header.Get("Accept")
		body := fmt.Sprintf(`{"tag_name":%q,"assets":[{"name":%q,"browser_download_url":%q,"size":123,"digest":"sha256:%s"}]}`,
			testTag, fileName, directURL, sha256Hex("payload"))
		return &http.Response{
			StatusCode: http.StatusOK,
			Body:       io.NopCloser(strings.NewReader(body)),
			Header:     make(http.Header),
		}, nil
	})}
	release, err := fetchReleaseMetadata(context.Background(), testTag)
	if err != nil {
		t.Fatalf("fetchReleaseMetadata() error = %v", err)
	}
	wantURL := "https://api.github.com/repos/xinmengqaq/bonbon-notes/releases/tags/" + testTag
	if gotURL != wantURL {
		t.Errorf("metadata URL = %q, want %q", gotURL, wantURL)
	}
	if !strings.Contains(strings.ToLower(gotAccept), "application/vnd.github+json") {
		t.Errorf("Accept header = %q", gotAccept)
	}
	if release.TagName != testTag || len(release.Assets) != 1 || release.Assets[0].Name != fileName || release.Assets[0].Size != 123 {
		t.Errorf("release = %+v", release)
	}

	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := fetchReleaseMetadata(ctx, testTag); !errors.Is(err, context.Canceled) {
		t.Errorf("canceled fetchReleaseMetadata() error = %v, want context.Canceled", err)
	}
}

func TestNormalizeReleaseVersion(t *testing.T) {
	valid := map[string]string{
		"1.2.3":                        "1.2.3",
		"v1.2.3":                       "1.2.3",
		"V1.2.3":                       "1.2.3",
		"1.2.3-alpha.1":                "1.2.3-alpha.1",
		"1.2.3-0.3.7":                  "1.2.3-0.3.7",
		"1.2.3+build.5":                "1.2.3+build.5",
		"1.2.3-rc.1+build.5":           "1.2.3-rc.1+build.5",
		"v1.2.3-rc.1+build.5":          "1.2.3-rc.1+build.5",
		"1.2.3-x-y-z+20130313144700":   "1.2.3-x-y-z+20130313144700",
		"0.0.0":                        "0.0.0",
		"10.20.30-beta.0+sha.abcdef01": "10.20.30-beta.0+sha.abcdef01",
	}
	for raw, want := range valid {
		got, ok := normalizeReleaseVersion(raw)
		if !ok || got != want {
			t.Errorf("normalizeReleaseVersion(%q) = %q, %v; want %q, true", raw, got, ok, want)
		}
	}
	invalid := []string{
		"",
		"v",
		" 1.2.3",
		"1.2.3 ",
		"1.2",
		"1.2.3.4",
		"01.02.03",
		"1.02.3",
		"1.2.03",
		"1.2.3-",
		"1.2.3+",
		"1.2.3-alpha..1",
		"1.2.3-alpha.",
		"1.2.3-.alpha",
		"1.2.3+build..1",
		"1.2.3+build.",
		"1.2.3+.build",
		"1.2.3+build+extra",
		"1.2.3-α",
		"1.2.3_build",
	}
	for _, raw := range invalid {
		if got, ok := normalizeReleaseVersion(raw); ok {
			t.Errorf("normalizeReleaseVersion(%q) = %q, true; want false", raw, got)
		}
	}
}

func TestDownloadMatchesNormalizedVersionWithBuild(t *testing.T) {
	payload := "installer-payload"
	version := "1.2.3-rc.1+build.5"
	tag := "v" + version
	fileName := fmt.Sprintf("tangzhi-setup-%s-%s.exe", version, runtime.GOARCH)
	directURL := fmt.Sprintf("https://github.com/xinmengqaq/bonbon-notes/releases/download/%s/%s", tag, fileName)
	direct := writePayload(t, payload)
	redirectGitHubTo(t, direct.URL)

	var fetchedTag string
	fetcher := func(ctx context.Context, gotTag string) (Release, error) {
		fetchedTag = gotTag
		return Release{
			TagName: "V" + version,
			Assets: []ReleaseAsset{{
				Name:               fileName,
				BrowserDownloadURL: directURL,
				Size:               int64(len(payload)),
				Digest:             "sha256:" + sha256Hex(payload),
			}},
		}, nil
	}
	result, err := Download(context.Background(), DownloadRequest{
		DirectURL:       directURL,
		Dir:             t.TempDir(),
		FileName:        fileName,
		ExpectedSize:    int64(len(payload)),
		ExpectedVersion: version,
		FetchRelease:    fetcher,
	})
	if err != nil {
		t.Fatalf("Download() error = %v", err)
	}
	if fetchedTag != tag {
		t.Errorf("metadata tag = %q, want %q", fetchedTag, tag)
	}
	if result.FileName != fileName {
		t.Errorf("Download() result = %+v, want %s", result, fileName)
	}
	if data, err := os.ReadFile(result.Path); err != nil || string(data) != payload {
		t.Fatalf("downloaded file = %q, %v, want %q", data, err, payload)
	}
}

func TestDownloadRejectsInvalidVersionsAndTags(t *testing.T) {
	arch := runtime.GOARCH
	baseVersion := "1.2.3+build.5"
	baseTag := "v" + baseVersion
	urlFor := func(tag, fileName string) string {
		return fmt.Sprintf("https://github.com/xinmengqaq/bonbon-notes/releases/download/%s/%s", tag, fileName)
	}
	nameFor := func(version string) string {
		return fmt.Sprintf("tangzhi-setup-%s-%s.exe", version, arch)
	}
	baseFile := nameFor(baseVersion)
	var fetchCalls atomic.Int32
	fetch := func(context.Context, string) (Release, error) {
		fetchCalls.Add(1)
		return Release{}, errors.New("should not fetch")
	}
	base := func() DownloadRequest {
		return DownloadRequest{
			DirectURL:       urlFor(baseTag, baseFile),
			Dir:             t.TempDir(),
			FileName:        baseFile,
			ExpectedVersion: baseVersion,
			FetchRelease:    fetch,
		}
	}
	for _, tag := range []string{"v01.02.03", "v1.2.3-alpha..1", "v1.2.3+build..1", "v1.2.3-"} {
		version := strings.TrimPrefix(tag, "v")
		file := nameFor(version)
		t.Run("tag "+tag, func(t *testing.T) {
			before := fetchCalls.Load()
			req := base()
			req.DirectURL = urlFor(tag, file)
			req.FileName = file
			req.ExpectedVersion = ""
			if _, err := Download(context.Background(), req); !errors.Is(err, ErrDownloadFailed) {
				t.Fatalf("Download() error = %v, want ErrDownloadFailed", err)
			}
			if fetchCalls.Load() != before {
				t.Errorf("metadata fetched for invalid release tag")
			}
		})
	}
	versionCases := []struct {
		name    string
		version string
	}{
		{"leading zero", "01.02.03"},
		{"invalid prerelease", "1.2.3-alpha..1"},
		{"invalid build", "1.2.3+build..1"},
		{"trailing plus", "1.2.3+"},
		{"missing build", "1.2.3"},
	}
	for _, tc := range versionCases {
		t.Run("version "+tc.name, func(t *testing.T) {
			before := fetchCalls.Load()
			req := base()
			req.ExpectedVersion = tc.version
			if _, err := Download(context.Background(), req); !errors.Is(err, ErrDownloadFailed) {
				t.Fatalf("Download() error = %v, want ErrDownloadFailed", err)
			}
			if fetchCalls.Load() != before {
				t.Errorf("metadata fetched for invalid version input")
			}
		})
	}
	t.Run("file name missing build", func(t *testing.T) {
		before := fetchCalls.Load()
		req := base()
		req.FileName = nameFor("1.2.3")
		req.DirectURL = urlFor(baseTag, req.FileName)
		req.ExpectedVersion = ""
		if _, err := Download(context.Background(), req); !errors.Is(err, ErrDownloadFailed) {
			t.Fatalf("Download() error = %v, want ErrDownloadFailed", err)
		}
		if fetchCalls.Load() != before {
			t.Errorf("metadata fetched for mismatched installer name")
		}
	})
}

func downloadCompletedForTest(t *testing.T, payload string) Result {
	t.Helper()
	fileName := testInstallerName(runtime.GOARCH)
	directURL := testDirectURL()
	direct := writePayload(t, payload)
	redirectGitHubTo(t, direct.URL)
	result, err := Download(context.Background(), DownloadRequest{
		DirectURL:       directURL,
		Dir:             t.TempDir(),
		FileName:        fileName,
		ExpectedVersion: testVersion,
		FetchRelease:    fixedRelease(directURL, fileName, int64(len(payload)), "sha256:"+sha256Hex(payload)),
	})
	if err != nil {
		t.Fatalf("setup Download() error = %v", err)
	}
	return result
}

func TestResultDiscardRemovesOnlyCompletedFile(t *testing.T) {
	t.Run("completed file removed", func(t *testing.T) {
		result := downloadCompletedForTest(t, "installer-payload")
		if err := result.Discard(); err != nil {
			t.Fatalf("Discard() error = %v", err)
		}
		if _, err := os.Stat(result.Path); !errors.Is(err, fs.ErrNotExist) {
			t.Errorf("Discard() left file behind: %v", err)
		}
	})
	t.Run("missing file returns success", func(t *testing.T) {
		result := downloadCompletedForTest(t, "installer-payload")
		if err := os.Remove(result.Path); err != nil {
			t.Fatal(err)
		}
		if err := result.Discard(); err != nil {
			t.Errorf("Discard() on missing file = %v, want nil", err)
		}
	})
	t.Run("replaced file kept", func(t *testing.T) {
		result := downloadCompletedForTest(t, "installer-payload")
		user := []byte("user-file")
		if err := os.Remove(result.Path); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(result.Path, user, 0o666); err != nil {
			t.Fatal(err)
		}
		if err := result.Discard(); err == nil {
			t.Errorf("Discard() on replaced file = nil, want error")
		}
		if data, err := os.ReadFile(result.Path); err != nil || string(data) != string(user) {
			t.Errorf("replaced file = %q, %v; want user bytes kept", data, err)
		}
	})
	t.Run("modified file kept", func(t *testing.T) {
		payload := "0123456789abcdef"
		result := downloadCompletedForTest(t, payload)
		user := []byte(strings.Repeat("x", len(payload)))
		if err := os.WriteFile(result.Path, user, 0o666); err != nil {
			t.Fatal(err)
		}
		if err := result.Discard(); err == nil {
			t.Errorf("Discard() on modified file = nil, want error")
		}
		if data, err := os.ReadFile(result.Path); err != nil || string(data) != string(user) {
			t.Errorf("modified file = %q, %v; want user bytes kept", data, err)
		}
	})
}

func TestDownloadCleansPlacedFileWhenCanceledAfterPlacement(t *testing.T) {
	payload := "installer-payload"
	fileName := testInstallerName(runtime.GOARCH)
	directURL := testDirectURL()
	direct := writePayload(t, payload)
	redirectGitHubTo(t, direct.URL)
	dir := t.TempDir()

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	oldPlace := placeNew
	t.Cleanup(func() { placeNew = oldPlace })
	placeNew = func(src, dst string) error {
		if err := oldPlace(src, dst); err != nil {
			return err
		}
		cancel()
		return nil
	}
	_, err := Download(ctx, DownloadRequest{
		DirectURL:       directURL,
		Dir:             dir,
		FileName:        fileName,
		ExpectedVersion: testVersion,
		FetchRelease:    fixedRelease(directURL, fileName, int64(len(payload)), "sha256:"+sha256Hex(payload)),
	})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("Download() error = %v, want context.Canceled", err)
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 0 {
		t.Errorf("canceled placement left files behind: %v", entries)
	}
}

func TestDownloadKeepsExternallyReplacedFileWhenCanceledAfterPlacement(t *testing.T) {
	payload := "installer-payload"
	for name, replace := range map[string]func(t *testing.T, path string) []byte{
		"replaced by another file": func(t *testing.T, path string) []byte {
			t.Helper()
			user := []byte("external-user-file")
			if err := os.Remove(path); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(path, user, 0o666); err != nil {
				t.Fatal(err)
			}
			return user
		},
		"overwritten in place": func(t *testing.T, path string) []byte {
			t.Helper()
			user := []byte(strings.Repeat("u", len(payload)))
			if err := os.WriteFile(path, user, 0o666); err != nil {
				t.Fatal(err)
			}
			return user
		},
	} {
		t.Run(name, func(t *testing.T) {
			fileName := testInstallerName(runtime.GOARCH)
			directURL := testDirectURL()
			direct := writePayload(t, payload)
			redirectGitHubTo(t, direct.URL)
			dir := t.TempDir()
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()

			oldPlace := placeNew
			t.Cleanup(func() { placeNew = oldPlace })
			var placedPath string
			var userBytes []byte
			placeNew = func(src, dst string) error {
				if err := oldPlace(src, dst); err != nil {
					return err
				}
				placedPath = dst
				userBytes = replace(t, dst)
				cancel()
				return nil
			}
			_, err := Download(ctx, DownloadRequest{
				DirectURL:       directURL,
				Dir:             dir,
				FileName:        fileName,
				ExpectedVersion: testVersion,
				FetchRelease:    fixedRelease(directURL, fileName, int64(len(payload)), "sha256:"+sha256Hex(payload)),
			})
			if !errors.Is(err, context.Canceled) {
				t.Fatalf("Download() error = %v, want context.Canceled", err)
			}
			if placedPath == "" {
				t.Fatal("placement hook did not run")
			}
			if data, err := os.ReadFile(placedPath); err != nil || string(data) != string(userBytes) {
				t.Errorf("external replacement = %q, %v; must not be deleted", data, err)
			}
			entries, err := os.ReadDir(dir)
			if err != nil {
				t.Fatal(err)
			}
			if len(entries) != 1 || entries[0].Name() != fileName {
				t.Errorf("dir entries after cancel = %v, want only %s", entries, fileName)
			}
		})
	}
}

func TestDownloadDoesNotRetryPlacementAfterCancel(t *testing.T) {
	payload := "installer-payload"
	fileName := testInstallerName(runtime.GOARCH)
	directURL := testDirectURL()
	direct := writePayload(t, payload)
	redirectGitHubTo(t, direct.URL)
	dir := t.TempDir()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	oldPlace := placeNew
	t.Cleanup(func() { placeNew = oldPlace })
	var calls int
	placeNew = func(src, dst string) error {
		calls++
		if calls == 1 {
			cancel()
			return &os.LinkError{Op: "rename", Old: src, New: dst, Err: fs.ErrExist}
		}
		return &os.LinkError{Op: "rename", Old: src, New: dst, Err: fs.ErrPermission}
	}
	_, err := Download(ctx, DownloadRequest{
		DirectURL:       directURL,
		Dir:             dir,
		FileName:        fileName,
		ExpectedVersion: testVersion,
		FetchRelease:    fixedRelease(directURL, fileName, int64(len(payload)), "sha256:"+sha256Hex(payload)),
	})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("Download() error = %v, want context.Canceled", err)
	}
	if calls != 1 {
		t.Errorf("placement attempts = %d, want 1 after cancel", calls)
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 0 {
		t.Errorf("canceled placement attempt left files behind: %v", entries)
	}
}
