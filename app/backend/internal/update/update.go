// Package update 负责更新检查所需的运行环境检测与安装包下载：
// 先走镜像加速，失败后回退 GitHub 直链，并按已写字节报告进度。
package update

import (
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// ErrDownloadFailed 表示所有候选地址都没能完整下载安装包；调用方据此报下载失败。
var ErrDownloadFailed = errors.New("update: cannot download the installer")

// PlatformInfo 是当前运行环境；Arch 用来匹配发布包里对应架构的安装包。
type PlatformInfo struct {
	OS      string `json:"os"`
	Version string `json:"version"`
	Arch    string `json:"arch"`
}

// Progress 是下载中推给页面的进度；Source 区分镜像与直链。
type Progress struct {
	Received int64  `json:"received"`
	Total    int64  `json:"total,omitempty"`
	Source   string `json:"source"`
}

// Result 是下载完成的安装包位置。
type Result struct {
	Path     string `json:"path"`
	FileName string `json:"fileName"`
}

// MirrorPrefixes 是 GitHub 发布包加速镜像前缀：按顺序尝试，都失败后回退直链。
// 镜像只加速下载，不改变安装包来源；地址格式为「前缀 + GitHub 原始地址」。
var MirrorPrefixes = []string{"https://gh-proxy.com/"}

const (
	sourceMirror = "mirror"
	sourceDirect = "direct"

	mirrorAttemptTimeout = 2 * time.Minute
	directAttemptTimeout = 10 * time.Minute
	progressInterval     = 100 * time.Millisecond
)

var httpClient = &http.Client{
	Timeout: directAttemptTimeout,
	Transport: &http.Transport{
		Proxy:                 http.ProxyFromEnvironment,
		ResponseHeaderTimeout: 15 * time.Second,
		TLSHandshakeTimeout:   8 * time.Second,
	},
}

type candidate struct {
	url     string
	source  string
	timeout time.Duration
}

// DownloadRequest 描述一次下载：候选地址由 DirectURL 与 MirrorPrefixes 组合，最后一定包含直链。
type DownloadRequest struct {
	DirectURL      string
	MirrorPrefixes []string
	Dir            string
	FileName       string
	ExpectedSize   int64
	OnProgress     func(Progress)
}

// Download 先试镜像、再试直链；每个候选都下载到同目录临时文件，校验大小后原子改名。
// 已有同名文件时自动加序号，绝不覆盖；失败或取消时临时文件会清掉。
func Download(ctx context.Context, req DownloadRequest) (Result, error) {
	if err := validateRequest(req); err != nil {
		return Result{}, fmt.Errorf("%w: %w", ErrDownloadFailed, err)
	}
	if err := os.MkdirAll(req.Dir, 0o755); err != nil {
		return Result{}, fmt.Errorf("%w: %w", ErrDownloadFailed, err)
	}

	var lastErr error
	for _, c := range buildCandidates(req) {
		if err := ctx.Err(); err != nil {
			return Result{}, err
		}
		path, err := tryDownload(ctx, req, c)
		if err == nil {
			return Result{Path: path, FileName: filepath.Base(path)}, nil
		}
		lastErr = err
	}
	if err := ctx.Err(); err != nil {
		return Result{}, err
	}
	if lastErr == nil {
		lastErr = errors.New("no candidate URL")
	}
	return Result{}, fmt.Errorf("%w: %w", ErrDownloadFailed, lastErr)
}

func validateRequest(req DownloadRequest) error {
	if req.DirectURL == "" || req.Dir == "" || req.FileName == "" {
		return errors.New("missing download target")
	}
	if filepath.Base(req.FileName) != req.FileName ||
		strings.ContainsAny(req.FileName, `/\`) ||
		req.FileName == "." || req.FileName == ".." {
		return errors.New("invalid file name")
	}
	if req.ExpectedSize < 0 {
		return errors.New("invalid expected size")
	}
	return nil
}

func buildCandidates(req DownloadRequest) []candidate {
	candidates := make([]candidate, 0, len(req.MirrorPrefixes)+1)
	for _, raw := range req.MirrorPrefixes {
		prefix := strings.TrimSpace(raw)
		if prefix == "" {
			continue
		}
		if !strings.HasSuffix(prefix, "/") {
			prefix += "/"
		}
		candidates = append(candidates, candidate{
			url:     prefix + req.DirectURL,
			source:  sourceMirror,
			timeout: mirrorAttemptTimeout,
		})
	}
	return append(candidates, candidate{
		url:     req.DirectURL,
		source:  sourceDirect,
		timeout: directAttemptTimeout,
	})
}

func tryDownload(ctx context.Context, req DownloadRequest, c candidate) (string, error) {
	attemptCtx, cancel := context.WithTimeout(ctx, c.timeout)
	defer cancel()

	httpReq, err := http.NewRequestWithContext(attemptCtx, http.MethodGet, c.url, nil)
	if err != nil {
		return "", err
	}
	resp, err := httpClient.Do(httpReq)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("unexpected status %d", resp.StatusCode)
	}

	total := resp.ContentLength
	if total <= 0 {
		total = req.ExpectedSize
	}
	if resp.ContentLength > 0 && req.ExpectedSize > 0 && resp.ContentLength != req.ExpectedSize {
		return "", fmt.Errorf("size mismatch: got %d, want %d", resp.ContentLength, req.ExpectedSize)
	}

	tmp, err := os.CreateTemp(req.Dir, ".tangzhi-update-*.part")
	if err != nil {
		return "", err
	}
	tmpName := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = tmp.Close()
			_ = os.Remove(tmpName)
		}
	}()

	report := func(received int64) {
		if req.OnProgress != nil {
			req.OnProgress(Progress{Received: received, Total: total, Source: c.source})
		}
	}
	report(0)

	received, err := copyWithProgress(tmp, resp.Body, report)
	if err != nil {
		return "", err
	}
	if total > 0 && received != total {
		return "", fmt.Errorf("incomplete download: got %d, want %d", received, total)
	}
	if req.ExpectedSize > 0 && received != req.ExpectedSize {
		return "", fmt.Errorf("size mismatch: got %d, want %d", received, req.ExpectedSize)
	}
	if err := tmp.Sync(); err != nil {
		return "", err
	}
	if err := tmp.Close(); err != nil {
		return "", err
	}

	finalPath, err := uniquePath(req.Dir, req.FileName)
	if err != nil {
		return "", err
	}
	if err := os.Rename(tmpName, finalPath); err != nil {
		return "", err
	}
	cleanup = false
	return finalPath, nil
}

func copyWithProgress(dst io.Writer, src io.Reader, report func(int64)) (int64, error) {
	buf := make([]byte, 32*1024)
	var written int64
	lastReport := time.Now()
	for {
		n, readErr := src.Read(buf)
		if n > 0 {
			if _, err := dst.Write(buf[:n]); err != nil {
				return written, err
			}
			written += int64(n)
			if time.Since(lastReport) >= progressInterval {
				report(written)
				lastReport = time.Now()
			}
		}
		if readErr == io.EOF {
			break
		}
		if readErr != nil {
			return written, readErr
		}
	}
	report(written)
	return written, nil
}

func uniquePath(dir, name string) (string, error) {
	ext := filepath.Ext(name)
	base := strings.TrimSuffix(name, ext)
	for i := 0; ; i++ {
		candidateName := name
		if i > 0 {
			candidateName = fmt.Sprintf("%s (%d)%s", base, i+1, ext)
		}
		p := filepath.Join(dir, candidateName)
		_, err := os.Stat(p)
		if errors.Is(err, fs.ErrNotExist) {
			return p, nil
		}
		if err != nil {
			return "", err
		}
	}
}
