package service

import "tangzhi/internal/settings"

// GetFonts 读取独立于主题的字体偏好。
func (s *Service) GetFonts() Result {
	return wrap("GetFonts", func() (any, error) {
		s.settingsMu.Lock()
		defer s.settingsMu.Unlock()
		return settings.LoadFonts(s.appData)
	})
}

// UpdateFonts 仅在上次确认的偏好仍有效时更新。
func (s *Service) UpdateFonts(previous, next settings.Fonts) Result {
	return wrap("UpdateFonts", func() (any, error) {
		s.settingsMu.Lock()
		defer s.settingsMu.Unlock()
		if err := settings.SaveFonts(s.appData, previous, next); err != nil {
			return nil, err
		}
		return next, nil
	})
}
