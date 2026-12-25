// Package update 负责更新检查所需的运行环境检测与安装包下载：
// 先核对官方发布元数据，再走镜像加速或 GitHub 直链，并按已写字节报告进度。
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
	"os"
	"path/filepath"
	"strings"
	"time"

	"tangzhi/internal/atomic"
)

// ErrDownloadFailed 表示所有可信候选地址都没能完整下载并校验安装包；调用方据此报下载失败。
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

type installerEvidence struct {
	info   os.FileInfo
	size   int64
	sha256 string
}

// Result 是下载完成的安装包位置；evidence 记录本次落位文件的身份、大小与 SHA-256，
// 供 service 打开前复核，不序列化给页面。
type Result struct {
	Path     string `json:"path"`
	FileName string `json:"fileName"`

	evidence *installerEvidence
}

// VerifyInstalled 复核 r.Path 仍是本次下载完成并落位的同一文件：身份、大小和 SHA-256 都一致。
// 未带完成证据、文件缺失、被替换或内容变化时返回错误。
func (r Result) VerifyInstalled() error {
	if r.Path == "" || r.evidence == nil || r.evidence.info == nil ||
		r.evidence.size <= 0 || r.evidence.sha256 == "" {
		return errors.New("update: missing installer evidence")
	}
	file, err := os.Open(r.Path)
	if err != nil {
		return err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return err
	}
	if !os.SameFile(r.evidence.info, info) || info.Size() != r.evidence.size {
		return errors.New("update: installer file changed")
	}
	hasher := sha256.New()
	if _, err := io.Copy(hasher, file); err != nil {
		return err
	}
	if hex.EncodeToString(hasher.Sum(nil)) != r.evidence.sha256 {
		return errors.New("update: installer digest changed")
	}
	return nil
}

// Discard 在取消后清理本次完成落位的安装包：仅当路径仍是本次证据同一文件时删除；
// 已不存在视为成功，身份或内容不符时不删除用户文件。
func (r Result) Discard() error {
	if r.Path == "" || r.evidence == nil {
		return errors.New("update: missing installer evidence")
	}
	return removeIfSame(r.Path, r.evidence.info, r.evidence.size, r.evidence.sha256)
}

func removeIfSame(path string, identity os.FileInfo, size int64, digest string) error {
	if path == "" || identity == nil || size <= 0 || digest == "" {
		return errors.New("update: missing installer evidence")
	}
	file, err := os.Open(path)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return nil
		}
		return err
	}
	info, err := file.Stat()
	if err != nil {
		_ = file.Close()
		return err
	}
	if !os.SameFile(identity, info) || info.Size() != size {
		_ = file.Close()
		return errors.New("update: installer file changed")
	}
	hasher := sha256.New()
	_, hashErr := io.Copy(hasher, file)
	closeErr := file.Close()
	if hashErr != nil {
		return hashErr
	}
	if closeErr != nil {
		return closeErr
	}
	if hex.EncodeToString(hasher.Sum(nil)) != digest {
		return errors.New("update: installer digest changed")
	}
	if err := os.Remove(path); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	return nil
}

// MirrorPrefixes 是 GitHub 发布包加速镜像前缀：与直链一起探测延迟后按快慢尝试。
// 镜像只加速下载，不改变安装包来源；地址格式为「前缀 + GitHub 原始地址」。
// 只有可信发布元数据提供合法 SHA-256 摘要时才启用镜像。
var MirrorPrefixes = []string{"https://gh-proxy.com/"}

const (
	sourceMirror = "mirror"
	sourceDirect = "direct"

	progressInterval = 100 * time.Millisecond
)

var (
	mirrorAttemptTimeout = 2 * time.Minute
	directAttemptTimeout = 10 * time.Minute

	// placeNew 测试可替换，用来注入落位失败或同名文件在落位前出现的情况。
	placeNew = atomic.PlaceNew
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
// DirectURL 必须是官方仓库指定 release tag 的安装包资产地址；元数据查询可注入固定样本供测试使用。
type DownloadRequest struct {
	DirectURL       string
	MirrorPrefixes  []string
	Dir             string
	FileName        string
	ExpectedSize    int64
	ExpectedVersion string
	ExpectedSHA256  string
	OnProgress      func(Progress)

	// FetchRelease 为空时查询官方 GitHub Release 元数据；测试注入固定样本，禁止真实联网。
	FetchRelease ReleaseFetcher
	// VerifyFile 是内容校验入口钩子；为空时比较本次流式计算出的 SHA-256 与可信元数据摘要。
	VerifyFile func(path, expectedSHA256 string) error
}

// Download 先核对官方发布元数据，再探测候选延迟并按快慢依次完整下载；每个候选都下载到同目录临时文件，
// 核对大小与可信摘要后用 PlaceNew 无覆盖落位。失败或取消时只清理本次临时文件。
func Download(ctx context.Context, req DownloadRequest) (Result, error) {
	target, err := validateRequest(req)
	if err != nil {
		return Result{}, fmt.Errorf("%w: %w", ErrDownloadFailed, err)
	}
	if err := ctx.Err(); err != nil {
		return Result{}, err
	}

	trusted, err := resolveTrustedTarget(ctx, req, target)
	if err != nil {
		if ctxErr := ctx.Err(); ctxErr != nil {
			return Result{}, ctxErr
		}
		return Result{}, fmt.Errorf("%w: %w", ErrDownloadFailed, err)
	}
	if err := ctx.Err(); err != nil {
		return Result{}, err
	}
	if err := os.MkdirAll(req.Dir, 0o755); err != nil {
		return Result{}, fmt.Errorf("%w: %w", ErrDownloadFailed, err)
	}

	candidates, err := rankCandidates(ctx, buildCandidates(req, trusted))
	if err != nil {
		return Result{}, err
	}
	var lastErr error
	for _, c := range candidates {
		if err := ctx.Err(); err != nil {
			return Result{}, err
		}
		result, err := tryDownload(ctx, req, trusted, c)
		if err == nil {
			return result, nil
		}
		if ctxErr := ctx.Err(); ctxErr != nil {
			return Result{}, ctxErr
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

func validateRequest(req DownloadRequest) (assetTarget, error) {
	if req.Dir == "" {
		return assetTarget{}, errors.New("missing download target")
	}
	return validateTarget(req.DirectURL, req.FileName, req.ExpectedSize, req.ExpectedVersion, req.ExpectedSHA256)
}

func buildCandidates(req DownloadRequest, trusted trustedTarget) []candidate {
	candidates := make([]candidate, 0, len(req.MirrorPrefixes)+1)
	// 没有可信元数据摘要时，镜像与校验依据无法分开：禁用第三方镜像，只接受官方 GitHub 直链。
	// 直连只提供来源渠道保证，不等于签名验证；仍核对来源、目标与大小。
	if trusted.sha256 != "" {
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
	}
	return append(candidates, candidate{
		url:     req.DirectURL,
		source:  sourceDirect,
		timeout: directAttemptTimeout,
	})
}

func tryDownload(ctx context.Context, req DownloadRequest, trusted trustedTarget, c candidate) (Result, error) {
	attemptCtx, cancel := context.WithTimeout(ctx, c.timeout)
	defer cancel()

	httpReq, err := http.NewRequestWithContext(attemptCtx, http.MethodGet, c.url, nil)
	if err != nil {
		return Result{}, err
	}
	resp, err := httpClient.Do(httpReq)
	if err != nil {
		return Result{}, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return Result{}, fmt.Errorf("unexpected status %d", resp.StatusCode)
	}

	total := trusted.size
	if resp.ContentLength > 0 && resp.ContentLength != total {
		return Result{}, fmt.Errorf("size mismatch: got %d, want %d", resp.ContentLength, total)
	}

	tmp, err := os.CreateTemp(req.Dir, ".tangzhi-update-*.part")
	if err != nil {
		return Result{}, err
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

	hasher := sha256.New()
	received, err := copyWithProgress(io.MultiWriter(tmp, hasher), resp.Body, report)
	if err != nil {
		return Result{}, err
	}
	if received != total {
		return Result{}, fmt.Errorf("size mismatch: got %d, want %d", received, total)
	}
	if err := tmp.Sync(); err != nil {
		return Result{}, err
	}
	info, err := tmp.Stat()
	if err != nil {
		return Result{}, err
	}
	if err := tmp.Close(); err != nil {
		return Result{}, err
	}

	actualSHA := hex.EncodeToString(hasher.Sum(nil))
	if trusted.sha256 != "" {
		if req.VerifyFile != nil {
			if err := req.VerifyFile(tmpName, trusted.sha256); err != nil {
				return Result{}, err
			}
		} else if actualSHA != trusted.sha256 {
			return Result{}, errors.New("sha256 mismatch")
		}
	}
	if err := ctx.Err(); err != nil {
		return Result{}, err
	}
	finalPath, err := placeInstaller(ctx, tmpName, req.Dir, req.FileName)
	if err != nil {
		return Result{}, err
	}
	if err := ctx.Err(); err != nil {
		// 取消后只清理仍是本次临时文件同一身份的落位产物，不能删掉被外部替换的同名文件。
		_ = removeIfSame(finalPath, info, received, actualSHA)
		return Result{}, err
	}
	cleanup = false
	return Result{
		Path:     finalPath,
		FileName: filepath.Base(finalPath),
		evidence: &installerEvidence{info: info, size: received, sha256: actualSHA},
	}, nil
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

func placeInstaller(ctx context.Context, tmpName, dir, name string) (string, error) {
	ext := filepath.Ext(name)
	base := strings.TrimSuffix(name, ext)
	for i := 0; ; i++ {
		if err := ctx.Err(); err != nil {
			return "", err
		}
		candidateName := name
		if i > 0 {
			candidateName = fmt.Sprintf("%s (%d)%s", base, i+1, ext)
		}
		dst := filepath.Join(dir, candidateName)
		err := placeNew(tmpName, dst)
		if err == nil {
			return dst, nil
		}
		if !errors.Is(err, fs.ErrExist) {
			return "", err
		}
	}
}
