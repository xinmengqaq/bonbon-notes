package service

import (
	"errors"
	"fmt"
	"net/url"
	"strings"

	"github.com/egoist/mygo"

	"tangzhi/internal/settings"
)

var (
	errExternalURL  = errors.New("service: only GitHub links can be opened")
	errExternalOpen = errors.New("service: cannot open the external link")
)

// openExternal 测试可替换它；正常构建用系统默认浏览器打开链接。
var openExternal = mygo.Shell.OpenExternal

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

// SettingsInput 是 UpdateSettings 的入参，只含主题。
type SettingsInput struct {
	Theme string `json:"theme"`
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
	s.settingsMu.Lock()
	defer s.settingsMu.Unlock()
	next := settings.Settings{Theme: in.Theme}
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
