package update

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"runtime"
	"strings"
	"time"
)

const (
	officialOwner = "xinmengqaq"
	officialRepo  = "bonbon-notes"

	installerPrefix = "tangzhi-setup-"
	installerSuffix = ".exe"

	releaseMetadataTimeout = 10 * time.Second
	releaseMetadataLimit   = 4 << 20
)

// ReleaseAsset 是官方 release 元数据中安装包资产的可信字段。
type ReleaseAsset struct {
	Name               string `json:"name"`
	BrowserDownloadURL string `json:"browser_download_url"`
	Size               int64  `json:"size"`
	Digest             string `json:"digest"`
}

// Release 是官方 release 元数据中核对下载目标所需的字段。
type Release struct {
	TagName string         `json:"tag_name"`
	Assets  []ReleaseAsset `json:"assets"`
}

// ReleaseFetcher 按 release tag 查询官方仓库元数据；测试注入固定样本，nil 使用 GitHub API。
type ReleaseFetcher func(ctx context.Context, tag string) (Release, error)

type assetTarget struct {
	tag         string
	version     string
	fileName    string
	expectedSHA string
}

type trustedTarget struct {
	size   int64
	sha256 string // 可信元数据提供的摘要；为空表示没有独立校验证据
}

// NormalizeSHA256 把 "sha256:<hex>" 或 64 位 hex 规范成小写 hex；非法格式返回 false。
func NormalizeSHA256(raw string) (string, bool) {
	hexPart := raw
	if len(raw) >= len("sha256:") && strings.EqualFold(raw[:len("sha256:")], "sha256:") {
		hexPart = raw[len("sha256:"):]
	}
	if len(hexPart) != sha256.Size*2 {
		return "", false
	}
	decoded, err := hex.DecodeString(hexPart)
	if err != nil || len(decoded) != sha256.Size {
		return "", false
	}
	return hex.EncodeToString(decoded), true
}

// ValidateTarget 校验下载目标的地址形状、官方仓库/标签、版本、当前架构与文件名规则，不发起网络请求。
func ValidateTarget(directURL, fileName string, expectedSize int64, version, expectedSHA256 string) error {
	_, err := validateTarget(directURL, fileName, expectedSize, version, expectedSHA256)
	return err
}

func validateTarget(directURL, fileName string, expectedSize int64, version, expectedSHA256 string) (assetTarget, error) {
	target, err := parseOfficialAssetURL(directURL, fileName)
	if err != nil {
		return assetTarget{}, err
	}
	if expectedSize < 0 {
		return assetTarget{}, errors.New("invalid expected size")
	}
	if version != "" {
		normalized, ok := normalizeReleaseVersion(version)
		if !ok || normalized != target.version {
			return assetTarget{}, errors.New("version does not match release tag")
		}
	}
	if expectedSHA256 != "" {
		normalized, ok := NormalizeSHA256(expectedSHA256)
		if !ok {
			return assetTarget{}, errors.New("invalid expected sha256")
		}
		target.expectedSHA = normalized
	}
	return target, nil
}

func parseOfficialAssetURL(raw, fileName string) (assetTarget, error) {
	if raw == "" || strings.TrimSpace(raw) != raw {
		return assetTarget{}, errors.New("invalid release url")
	}
	u, err := url.Parse(raw)
	if err != nil || !strings.EqualFold(u.Scheme, "https") || u.User != nil || u.Opaque != "" ||
		u.Port() != "" || !strings.EqualFold(u.Hostname(), "github.com") ||
		u.RawQuery != "" || u.ForceQuery || u.Fragment != "" {
		return assetTarget{}, errors.New("invalid release url")
	}
	if !strings.HasPrefix(u.Path, "/") || strings.HasSuffix(u.Path, "/") {
		return assetTarget{}, errors.New("invalid release url")
	}
	segments := strings.Split(strings.TrimPrefix(u.Path, "/"), "/")
	if len(segments) != 6 || segments[2] != "releases" || segments[3] != "download" {
		return assetTarget{}, errors.New("invalid release url")
	}
	for _, segment := range segments {
		if !safePathSegment(segment) {
			return assetTarget{}, errors.New("invalid release url")
		}
	}
	if segments[0] != officialOwner || segments[1] != officialRepo {
		return assetTarget{}, errors.New("release is not from the official project")
	}
	if fileName == "" || segments[5] != fileName {
		return assetTarget{}, errors.New("invalid file name")
	}
	version, ok := normalizeReleaseVersion(segments[4])
	if !ok {
		return assetTarget{}, errors.New("invalid release tag")
	}
	wantName := fmt.Sprintf("%s%s-%s%s", installerPrefix, version, runtime.GOARCH, installerSuffix)
	if fileName != wantName {
		return assetTarget{}, errors.New("installer name does not match version and arch")
	}
	return assetTarget{tag: segments[4], version: version, fileName: fileName}, nil
}

var releaseVersionPattern = regexp.MustCompile(`^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$`)

// normalizeReleaseVersion 校验并规范化 release 版本：可选前导 v/V + 严格 X.Y.Z + 可选 prerelease/build，
// 保留 prerelease 与 build 元数据；规则与前端 parseVersion/normalizeVersion 保持一致。
func normalizeReleaseVersion(raw string) (string, bool) {
	if raw == "" || strings.TrimSpace(raw) != raw {
		return "", false
	}
	body := raw
	if body[0] == 'v' || body[0] == 'V' {
		body = body[1:]
	}
	if !releaseVersionPattern.MatchString(body) {
		return "", false
	}
	return body, true
}

func safePathSegment(segment string) bool {
	if segment == "" || segment == "." || segment == ".." {
		return false
	}
	for _, r := range segment {
		switch {
		case r >= 'a' && r <= 'z', r >= 'A' && r <= 'Z', r >= '0' && r <= '9',
			r == '.', r == '_', r == '-', r == '+':
		default:
			return false
		}
	}
	return true
}

func resolveTrustedTarget(ctx context.Context, req DownloadRequest, target assetTarget) (trustedTarget, error) {
	fetch := req.FetchRelease
	if fetch == nil {
		fetch = fetchReleaseMetadata
	}
	release, err := fetch(ctx, target.tag)
	if err != nil {
		return trustedTarget{}, err
	}
	metadataVersion, ok := normalizeReleaseVersion(release.TagName)
	if !ok || metadataVersion != target.version {
		return trustedTarget{}, errors.New("release tag mismatch")
	}
	var asset *ReleaseAsset
	for i := range release.Assets {
		item := &release.Assets[i]
		if item.Name != target.fileName {
			continue
		}
		if asset != nil {
			return trustedTarget{}, errors.New("duplicate release asset")
		}
		asset = item
	}
	if asset == nil {
		return trustedTarget{}, errors.New("release asset not found")
	}
	if asset.BrowserDownloadURL != req.DirectURL {
		return trustedTarget{}, errors.New("release asset url mismatch")
	}
	if asset.Size <= 0 {
		return trustedTarget{}, errors.New("invalid release asset size")
	}
	if req.ExpectedSize > 0 && req.ExpectedSize != asset.Size {
		return trustedTarget{}, errors.New("release asset size mismatch")
	}
	trustedSHA := ""
	if digest, ok := NormalizeSHA256(asset.Digest); ok {
		trustedSHA = digest
	}
	if trustedSHA != "" && target.expectedSHA != "" && trustedSHA != target.expectedSHA {
		return trustedTarget{}, errors.New("release asset digest mismatch")
	}
	return trustedTarget{size: asset.Size, sha256: trustedSHA}, nil
}

// fetchReleaseMetadata 查询官方仓库指定 tag 的 GitHub Release 元数据；遵循父 ctx 取消并限制等待时间。
func fetchReleaseMetadata(ctx context.Context, tag string) (Release, error) {
	ctx, cancel := context.WithTimeout(ctx, releaseMetadataTimeout)
	defer cancel()
	if err := ctx.Err(); err != nil {
		return Release{}, err
	}
	endpoint := fmt.Sprintf("https://api.github.com/repos/%s/%s/releases/tags/%s",
		officialOwner, officialRepo, url.PathEscape(tag))
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return Release{}, err
	}
	req.Header.Set("Accept", "application/vnd.github+json")
	req.Header.Set("User-Agent", "tangzhi-update")
	resp, err := httpClient.Do(req)
	if err != nil {
		return Release{}, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return Release{}, fmt.Errorf("release metadata status %d", resp.StatusCode)
	}
	var release Release
	if err := json.NewDecoder(io.LimitReader(resp.Body, releaseMetadataLimit)).Decode(&release); err != nil {
		return Release{}, fmt.Errorf("invalid release metadata: %w", err)
	}
	return release, nil
}
