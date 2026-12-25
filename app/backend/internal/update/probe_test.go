package update

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"runtime"
	"strconv"
	"sync/atomic"
	"testing"
	"time"
)

func setProbeLatencies(t *testing.T, latencies map[string]time.Duration) {
	t.Helper()
	old := probeURL
	t.Cleanup(func() { probeURL = old })
	probeURL = func(ctx context.Context, raw string) (time.Duration, bool) {
		if err := ctx.Err(); err != nil {
			return 0, false
		}
		latency, ok := latencies[raw]
		return latency, ok
	}
}

func TestProbeCandidateUsesRangeAndAcceptsOnlyUsableResponses(t *testing.T) {
	cases := []struct {
		name   string
		status int
		body   string
		want   bool
	}{
		{name: "partial content", status: http.StatusPartialContent, body: "abc", want: true},
		{name: "range ignored", status: http.StatusOK, body: "abc", want: true},
		{name: "forbidden", status: http.StatusForbidden, body: "abc", want: false},
		{name: "empty body", status: http.StatusOK, body: "", want: false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method != http.MethodGet || r.Header.Get("Range") != probeRange {
					t.Errorf("probe request method=%q range=%q, want GET %q", r.Method, r.Header.Get("Range"), probeRange)
				}
				w.WriteHeader(tc.status)
				_, _ = w.Write([]byte(tc.body))
			}))
			t.Cleanup(server.Close)

			_, ok := probeCandidate(context.Background(), server.URL)
			if ok != tc.want {
				t.Errorf("probeCandidate() ok = %v, want %v", ok, tc.want)
			}
		})
	}
}

func TestProbeCandidateHonorsContextCancellation(t *testing.T) {
	started := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		close(started)
		<-r.Context().Done()
	}))
	t.Cleanup(server.Close)

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan bool, 1)
	go func() {
		_, ok := probeCandidate(ctx, server.URL)
		done <- ok
	}()
	select {
	case <-started:
	case <-time.After(3 * time.Second):
		t.Fatal("probe did not start")
	}
	cancel()
	select {
	case ok := <-done:
		if ok {
			t.Fatal("canceled probe reported success")
		}
	case <-time.After(3 * time.Second):
		t.Fatal("probe did not stop after cancel")
	}
}

func TestRankCandidatesSortsByLatencyAndStableFallback(t *testing.T) {
	const (
		mirrorOne = "https://mirror-one.invalid/file.exe"
		mirrorTwo = "https://mirror-two.invalid/file.exe"
		direct    = "https://github.com/o/r/releases/download/v1/file.exe"
	)
	original := []candidate{
		{url: mirrorOne, source: sourceMirror},
		{url: mirrorTwo, source: sourceMirror},
		{url: direct, source: sourceDirect},
	}
	cases := []struct {
		name      string
		latencies map[string]time.Duration
		want      []string
	}{
		{
			name: "direct faster",
			latencies: map[string]time.Duration{
				mirrorOne: 30 * time.Millisecond,
				mirrorTwo: 20 * time.Millisecond,
				direct:    10 * time.Millisecond,
			},
			want: []string{direct, mirrorTwo, mirrorOne},
		},
		{
			name: "tie keeps original order",
			latencies: map[string]time.Duration{
				mirrorOne: 10 * time.Millisecond,
				mirrorTwo: 10 * time.Millisecond,
				direct:    10 * time.Millisecond,
			},
			want: []string{mirrorOne, mirrorTwo, direct},
		},
		{
			name: "failed probes go after reachable candidates",
			latencies: map[string]time.Duration{
				mirrorTwo: 5 * time.Millisecond,
			},
			want: []string{mirrorTwo, mirrorOne, direct},
		},
		{
			name:      "all probes fail keeps original order",
			latencies: map[string]time.Duration{},
			want:      []string{mirrorOne, mirrorTwo, direct},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			setProbeLatencies(t, tc.latencies)
			got, err := rankCandidates(context.Background(), original)
			if err != nil {
				t.Fatalf("rankCandidates() error = %v", err)
			}
			if len(got) != len(tc.want) {
				t.Fatalf("rankCandidates() len = %d, want %d", len(got), len(tc.want))
			}
			for i := range tc.want {
				if got[i].url != tc.want[i] {
					t.Errorf("candidate[%d] = %q, want %q", i, got[i].url, tc.want[i])
				}
			}
		})
	}
}

func TestDownloadUsesFasterDirectWhileMirrorIsReachable(t *testing.T) {
	payload := "direct-installer"
	fileName := testInstallerName(runtime.GOARCH)
	directURL := testDirectURL()
	var mirrorCalls atomic.Int32
	mirror := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mirrorCalls.Add(1)
		_, _ = w.Write([]byte("should not be downloaded"))
	}))
	t.Cleanup(mirror.Close)
	direct := writePayload(t, payload)
	redirectGitHubTo(t, direct.URL)
	setProbeLatencies(t, map[string]time.Duration{
		mirror.URL + "/" + directURL: 100 * time.Millisecond,
		directURL:                    time.Millisecond,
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
	if mirrorCalls.Load() != 0 {
		t.Errorf("mirror full download count = %d, want 0", mirrorCalls.Load())
	}
	if data, err := os.ReadFile(result.Path); err != nil || string(data) != payload {
		t.Fatalf("downloaded file = %q, %v, want %q", data, err, payload)
	}
	if len(progress) == 0 || progress[len(progress)-1].Source != sourceDirect {
		t.Errorf("progress = %+v, want final source direct", progress)
	}
}

func TestDownloadFallsBackInOriginalOrderWhenAllProbesFail(t *testing.T) {
	payload := "mirror-installer"
	fileName := testInstallerName(runtime.GOARCH)
	directURL := testDirectURL()
	var mirrorCalls atomic.Int32
	mirror := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mirrorCalls.Add(1)
		_, _ = w.Write([]byte(payload))
	}))
	t.Cleanup(mirror.Close)
	var directCalls atomic.Int32
	direct := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		directCalls.Add(1)
		_, _ = w.Write([]byte("should not be used"))
	}))
	t.Cleanup(direct.Close)
	redirectGitHubTo(t, direct.URL)
	setProbeLatencies(t, map[string]time.Duration{})

	result, err := Download(context.Background(), DownloadRequest{
		DirectURL:       directURL,
		MirrorPrefixes:  []string{mirror.URL},
		Dir:             t.TempDir(),
		FileName:        fileName,
		ExpectedSize:    int64(len(payload)),
		ExpectedVersion: testVersion,
		FetchRelease:    fixedRelease(directURL, fileName, int64(len(payload)), "sha256:"+sha256Hex(payload)),
	})
	if err != nil {
		t.Fatalf("Download() error = %v", err)
	}
	if mirrorCalls.Load() != 1 || directCalls.Load() != 0 {
		t.Errorf("download calls mirror=%d direct=%d, want 1 and 0", mirrorCalls.Load(), directCalls.Load())
	}
	if data, err := os.ReadFile(result.Path); err != nil || string(data) != payload {
		t.Fatalf("downloaded file = %q, %v, want %q", data, err, payload)
	}
}

func TestDownloadCancelDuringProbeLeavesNoFiles(t *testing.T) {
	old := probeURL
	t.Cleanup(func() { probeURL = old })
	started := make(chan struct{}, 2)
	probeURL = func(ctx context.Context, _ string) (time.Duration, bool) {
		started <- struct{}{}
		<-ctx.Done()
		return 0, false
	}

	fileName := testInstallerName(runtime.GOARCH)
	directURL := testDirectURL()
	dir := t.TempDir()
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() {
		_, err := Download(ctx, DownloadRequest{
			DirectURL:       directURL,
			MirrorPrefixes:  []string{"https://mirror.invalid/"},
			Dir:             dir,
			FileName:        fileName,
			ExpectedSize:    10,
			ExpectedVersion: testVersion,
			FetchRelease:    fixedRelease(directURL, fileName, 10, "sha256:"+sha256Hex("0123456789")),
		})
		done <- err
	}()
	for i := 0; i < 2; i++ {
		select {
		case <-started:
		case <-time.After(3 * time.Second):
			t.Fatal("probe did not start")
		}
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
		t.Errorf("canceled probe left files behind: %v", entries)
	}
}

func TestDownloadDoesNotSwitchFromSlowChosenCandidate(t *testing.T) {
	payload := "slow-but-complete-installer"
	fileName := testInstallerName(runtime.GOARCH)
	directURL := testDirectURL()
	firstHalf := make(chan struct{})
	release := make(chan struct{})
	direct := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Length", strconv.Itoa(len(payload)))
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(payload[:len(payload)/2]))
		if flusher, ok := w.(http.Flusher); ok {
			flusher.Flush()
		}
		close(firstHalf)
		<-release
		_, _ = w.Write([]byte(payload[len(payload)/2:]))
	}))
	t.Cleanup(direct.Close)
	redirectGitHubTo(t, direct.URL)
	var mirrorCalls atomic.Int32
	mirror := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mirrorCalls.Add(1)
		_, _ = w.Write([]byte(payload))
	}))
	t.Cleanup(mirror.Close)
	setProbeLatencies(t, map[string]time.Duration{
		mirror.URL + "/" + directURL: 100 * time.Millisecond,
		directURL:                    time.Millisecond,
	})

	done := make(chan error, 1)
	var result Result
	go func() {
		var err error
		result, err = Download(context.Background(), DownloadRequest{
			DirectURL:       directURL,
			MirrorPrefixes:  []string{mirror.URL},
			Dir:             t.TempDir(),
			FileName:        fileName,
			ExpectedSize:    int64(len(payload)),
			ExpectedVersion: testVersion,
			FetchRelease:    fixedRelease(directURL, fileName, int64(len(payload)), "sha256:"+sha256Hex(payload)),
		})
		done <- err
	}()
	select {
	case <-firstHalf:
	case <-time.After(3 * time.Second):
		t.Fatal("chosen download did not start")
	}
	select {
	case err := <-done:
		t.Fatalf("Download() finished early: %v", err)
	default:
	}
	if mirrorCalls.Load() != 0 {
		t.Errorf("mirror called %d times while chosen direct was still downloading", mirrorCalls.Load())
	}
	close(release)
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("Download() error = %v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("chosen download did not finish")
	}
	if mirrorCalls.Load() != 0 {
		t.Errorf("mirror called %d times after chosen direct completed", mirrorCalls.Load())
	}
	if data, err := os.ReadFile(result.Path); err != nil || string(data) != payload {
		t.Fatalf("downloaded file = %q, %v, want %q", data, err, payload)
	}
}
