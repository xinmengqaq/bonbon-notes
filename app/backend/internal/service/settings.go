package service

import (
	"context"
	"errors"
	"fmt"
	"net/url"
	"path/filepath"
	"strings"

	"github.com/egoist/mygo"

	"tangzhi/internal/logx"
	"tangzhi/internal/settings"
	"tangzhi/internal/update"
)

var (
	errExternalURL     = errors.New("service: only GitHub links can be opened")
	errExternalOpen    = errors.New("service: cannot open the external link")
	errUpdateTarget    = errors.New("service: the update download target is not a GitHub release asset")
	errUpdateDownload  = errors.New("service: cannot download the update installer")
	errUpdateBusy      = errors.New("service: an update download is already running")
	errUpdateInstaller = errors.New("service: cannot open the downloaded installer")
)

// openExternal 测试可替换它；正常构建用系统默认浏览器打开链接。
var openExternal = mygo.Shell.OpenExternal

// downloadsDir / downloadFile / openInstaller 测试可替换，覆盖系统下载目录与下载、打开失败路径。
var (
	downloadsDir  = func() (string, error) { return mygo.App.Path(mygo.PathDownloads) }
	downloadFile  = update.Download
	openInstaller = mygo.Shell.OpenPath
)

// UpdateProgress 是下载中推给页面的进度；Source 为 mirror / direct。
type UpdateProgress struct {
	Received int64  `json:"received"`
	Total    int64  `json:"total,omitempty"`
	Source   string `json:"source"`
}

var updateProgressEvent = mygo.NewEvent[UpdateProgress]("update:progress")

func emitUpdateProgressEvent(p UpdateProgress) {
	if err := updateProgressEvent.Broadcast(p); err != nil {
		logx.For(logx.Store).Warn("EmitUpdateProgress", logx.SysCode(err))
	}
}

// emitUpdateProgress 测试可替换它，不依赖真实窗口也能核对进度事件内容。
var emitUpdateProgress = emitUpdateProgressEvent

// UpdateDownloadInput 是 DownloadUpdate 的入参；URL/FileName 来自 GitHub Release 资产列表，Size 用来校验完整性。
type UpdateDownloadInput struct {
	URL      string `json:"url"`
	FileName string `json:"fileName"`
	Size     int64  `json:"size"`
}

// isGitHubLink 只放行 https://github.com/...：别的协议、主机、端口和 userinfo 都拒绝。
func isGitHubLink(raw string) bool {
	if raw == "" || strings.TrimSpace(raw) != raw {
		return false
	}
	u, err := url.Parse(raw)
	if err != nil || !strings.EqualFold(u.Scheme, "https") || u.User != nil {
		return false
	}
	if u.Opaque != "" || u.Port() != "" || !strings.EqualFold(u.Hostname(), "github.com") {
		return false
	}
	return true
}

// SettingsInput 是 UpdateSettings 的入参：主题与代码块偏好。
type SettingsInput struct {
	Theme     string `json:"theme"`
	CodeBlock string `json:"codeBlock"`
}

// getSettings 读用户级设置；缺失或损坏时返回默认值，不影响启动与笔记库。
func (s *Service) getSettings() (any, error) {
	s.settingsMu.Lock()
	defer s.settingsMu.Unlock()
	return settings.Load(s.appData)
}

// updateSettings 先校验再落盘，成功后返回更新后的完整设置。
func (s *Service) updateSettings(in SettingsInput) (any, error) {
	if err := settings.Validate(in.Theme); err != nil {
		return nil, err
	}
	if err := settings.ValidateCodeBlock(in.CodeBlock); err != nil {
		return nil, err
	}
	s.settingsMu.Lock()
	defer s.settingsMu.Unlock()
	next := settings.Settings{Theme: in.Theme, CodeBlock: in.CodeBlock}
	if err := settings.Save(s.appData, next); err != nil {
		return nil, err
	}
	return next, nil
}

func (s *Service) openExternalLink(raw string) (any, error) {
	if !isGitHubLink(raw) {
		return nil, errExternalURL
	}
	if err := openExternal(raw); err != nil {
		return nil, fmt.Errorf("%w: %w", errExternalOpen, err)
	}
	return nil, nil
}

func (s *Service) platformInfo() (any, error) {
	return update.CurrentPlatform(), nil
}

// validateUpdateDownload 只接受 GitHub Release 的安装包直链：协议、主机、路径段与文件名都要对得上，
// 避免页面把任意地址或任意落盘名交给后端。
func validateUpdateDownload(in UpdateDownloadInput) error {
	if in.URL == "" || strings.TrimSpace(in.URL) != in.URL || in.Size < 0 {
		return errUpdateTarget
	}
	u, err := url.Parse(in.URL)
	if err != nil || !strings.EqualFold(u.Scheme, "https") || u.User != nil || u.Opaque != "" ||
		u.Port() != "" || !strings.EqualFold(u.Hostname(), "github.com") ||
		u.RawQuery != "" || u.ForceQuery || u.Fragment != "" {
		return errUpdateTarget
	}
	if !strings.HasPrefix(u.Path, "/") || strings.HasSuffix(u.Path, "/") {
		return errUpdateTarget
	}
	segments := strings.Split(strings.TrimPrefix(u.Path, "/"), "/")
	if len(segments) != 6 || segments[2] != "releases" || segments[3] != "download" {
		return errUpdateTarget
	}
	for _, segment := range segments {
		if !safePathSegment(segment) {
			return errUpdateTarget
		}
	}
	if segments[5] != in.FileName || !validUpdateFileName(in.FileName) {
		return errUpdateTarget
	}
	return nil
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

func validUpdateFileName(name string) bool {
	if !strings.HasPrefix(name, "tangzhi-setup-") || !strings.HasSuffix(name, ".exe") {
		return false
	}
	if filepath.Base(name) != name || strings.ContainsAny(name, `/\`) {
		return false
	}
	return safePathSegment(name)
}

// downloadUpdate 先试镜像再回退直链；同一时间只允许一个下载，成功后记下路径供打开按钮使用。
func (s *Service) downloadUpdate(ctx context.Context, in UpdateDownloadInput) (any, error) {
	if err := validateUpdateDownload(in); err != nil {
		return nil, err
	}
	dir, err := downloadsDir()
	if err != nil {
		return nil, fmt.Errorf("%w: %w", errUpdateDownload, err)
	}

	s.updateMu.Lock()
	if s.updateDownloading {
		s.updateMu.Unlock()
		return nil, errUpdateBusy
	}
	s.updateDownloading = true
	s.updateMu.Unlock()
	defer func() {
		s.updateMu.Lock()
		s.updateDownloading = false
		s.updateMu.Unlock()
	}()

	res, err := downloadFile(ctx, update.DownloadRequest{
		DirectURL:      in.URL,
		MirrorPrefixes: update.MirrorPrefixes,
		Dir:            dir,
		FileName:       in.FileName,
		ExpectedSize:   in.Size,
		OnProgress: func(p update.Progress) {
			emitUpdateProgress(UpdateProgress{Received: p.Received, Total: p.Total, Source: p.Source})
		},
	})
	if err != nil {
		return nil, fmt.Errorf("%w: %w", errUpdateDownload, err)
	}

	s.updateMu.Lock()
	s.lastUpdatePath = res.Path
	s.updateMu.Unlock()
	return res, nil
}

func (s *Service) openUpdateInstaller() (any, error) {
	s.updateMu.Lock()
	path := s.lastUpdatePath
	s.updateMu.Unlock()
	if path == "" {
		return nil, errUpdateInstaller
	}
	if err := openInstaller(path); err != nil {
		return nil, fmt.Errorf("%w: %w", errUpdateInstaller, err)
	}
	return nil, nil
}
