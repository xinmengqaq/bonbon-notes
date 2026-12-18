package service

import (
	"context"
	"errors"
	"fmt"
	"net/url"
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
// Version 是官方 release 版本（可空），SHA256 是官方资产摘要（可空）；后端仍独立查询官方元数据核对。
type UpdateDownloadInput struct {
	URL      string `json:"url"`
	FileName string `json:"fileName"`
	Size     int64  `json:"size"`
	Version  string `json:"version"`
	SHA256   string `json:"sha256"`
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

// validateUpdateDownload 只接受官方仓库 release 的安装包直链：地址形状、版本、当前架构、
// 文件名与摘要格式都由 update 包校验，避免页面把任意地址、任意落盘名或非法摘要交给后端。
func validateUpdateDownload(in UpdateDownloadInput) error {
	if err := update.ValidateTarget(in.URL, in.FileName, in.Size, in.Version, in.SHA256); err != nil {
		return errUpdateTarget
	}
	return nil
}

// downloadUpdate 先核对官方发布信息，再试镜像、回退直链；同一时间只允许一个下载。
// 有效请求一旦被接受就清除旧安装包记录；只有完整校验并落位的本次产物才登记，失败或取消不保留可打开路径。
func (s *Service) downloadUpdate(ctx context.Context, in UpdateDownloadInput) (any, error) {
	if err := validateUpdateDownload(in); err != nil {
		return nil, err
	}

	s.updateMu.Lock()
	if s.updateDownloading {
		s.updateMu.Unlock()
		return nil, errUpdateBusy
	}
	s.updateDownloading = true
	s.lastUpdate = update.Result{}
	s.updateMu.Unlock()
	defer func() {
		s.updateMu.Lock()
		s.updateDownloading = false
		s.updateMu.Unlock()
	}()

	if ctx.Err() != nil {
		return nil, nil
	}
	dir, err := downloadsDir()
	if err != nil {
		return nil, fmt.Errorf("%w: %w", errUpdateDownload, err)
	}

	res, err := downloadFile(ctx, update.DownloadRequest{
		DirectURL:       in.URL,
		MirrorPrefixes:  update.MirrorPrefixes,
		Dir:             dir,
		FileName:        in.FileName,
		ExpectedSize:    in.Size,
		ExpectedVersion: in.Version,
		ExpectedSHA256:  in.SHA256,
		OnProgress: func(p update.Progress) {
			emitUpdateProgress(UpdateProgress{Received: p.Received, Total: p.Total, Source: p.Source})
		},
	})
	if err != nil {
		if ctx.Err() != nil || errors.Is(err, context.Canceled) {
			return nil, nil
		}
		return nil, fmt.Errorf("%w: %w", errUpdateDownload, err)
	}
	if ctx.Err() != nil {
		_ = res.Discard()
		return nil, nil
	}

	s.updateMu.Lock()
	if ctx.Err() != nil {
		s.updateMu.Unlock()
		_ = res.Discard()
		return nil, nil
	}
	s.lastUpdate = res
	syncPoint("update:after-register")
	if ctx.Err() != nil {
		s.lastUpdate = update.Result{}
		s.updateMu.Unlock()
		_ = res.Discard()
		return nil, nil
	}
	s.updateMu.Unlock()
	return res, nil
}

func (s *Service) openUpdateInstaller() (any, error) {
	s.updateMu.Lock()
	defer s.updateMu.Unlock()
	res := s.lastUpdate
	if res.Path == "" {
		return nil, errUpdateInstaller
	}
	if err := res.VerifyInstalled(); err != nil {
		s.lastUpdate = update.Result{}
		return nil, errUpdateInstaller
	}
	// 持 updateMu 到系统打开返回：复核与使用之间不能让并发的新下载清除记录或替换目标。
	if err := openInstaller(res.Path); err != nil {
		return nil, fmt.Errorf("%w: %w", errUpdateInstaller, err)
	}
	return nil, nil
}
