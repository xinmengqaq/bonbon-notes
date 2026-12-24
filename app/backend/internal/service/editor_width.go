package service

import "tangzhi/internal/settings"

// GetEditorWidth 读取用户级编辑器宽度偏好；缺失或损坏时由设置层回退默认值。
func (s *Service) GetEditorWidth() Result {
	return wrap("GetEditorWidth", func() (any, error) {
		s.settingsMu.Lock()
		defer s.settingsMu.Unlock()
		return settings.LoadEditorWidth(s.appData)
	})
}

// UpdateEditorWidth 校验并原子保存编辑器宽度；与其他偏好文件共用 settingsMu 串行化。
func (s *Service) UpdateEditorWidth(width int) Result {
	return wrap("UpdateEditorWidth", func() (any, error) {
		s.settingsMu.Lock()
		defer s.settingsMu.Unlock()
		if err := settings.SaveEditorWidth(s.appData, width); err != nil {
			return nil, err
		}
		return width, nil
	})
}
