// Package settings 存用户级偏好，放在 %AppData%，不进笔记库，也不混进 config.json。
package settings

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"

	"tangzhi/internal/atomic"
)

// Settings 是用户级偏好；Theme 只允许 default / blossom，CodeBlock 只允许 compact / full。
type Settings struct {
	Theme     string `json:"theme"`
	CodeBlock string `json:"codeBlock"`
}

const (
	ThemeDefault = "default"
	ThemeBlossom = "blossom"

	CodeBlockCompact = "compact"
	CodeBlockFull    = "full"
)

var (
	ErrInvalidTheme     = errors.New("settings: unknown theme")
	ErrInvalidCodeBlock = errors.New("settings: unknown code block mode")
)

// readSettingsFile / writeSettingsFile 测试可注入读写失败，验证损坏回退与保存失败保留旧文件。
var (
	readSettingsFile  = os.ReadFile
	writeSettingsFile = atomic.Write
)

// Path 是用户级设置文件；始终在 appData 下，绝不写入库根。
func Path(appData string) string {
	return filepath.Join(appData, "settings.json")
}

// Default 是缺失、损坏或未知取值时使用的设置。
func Default() Settings {
	return Settings{Theme: ThemeDefault, CodeBlock: CodeBlockCompact}
}

// Validate 只放行已知主题；空值与大小写变体都算非法。
func Validate(theme string) error {
	if theme != ThemeDefault && theme != ThemeBlossom {
		return fmt.Errorf("%w: %q", ErrInvalidTheme, theme)
	}
	return nil
}

// ValidateCodeBlock 只放行收紧（compact）与全开（full）两种代码块偏好。
func ValidateCodeBlock(mode string) error {
	if mode != CodeBlockCompact && mode != CodeBlockFull {
		return fmt.Errorf("%w: %q", ErrInvalidCodeBlock, mode)
	}
	return nil
}

// Load 读取设置；缺失、内容损坏或取值未知都回退默认，不阻断启动。
// 旧版只写 theme 的文件保留主题，缺失的 codeBlock 按 compact 处理。
// IO 读取失败返回错误并保留原文件：不能当成文件不存在，也不能让后续保存误覆盖未知状态。
func Load(appData string) (Settings, error) {
	data, err := readSettingsFile(Path(appData))
	if errors.Is(err, fs.ErrNotExist) {
		return Default(), nil
	}
	if err != nil {
		return Default(), fmt.Errorf("settings: read: %w", err)
	}
	var s Settings
	if err := json.Unmarshal(data, &s); err != nil {
		return Default(), nil
	}
	if Validate(s.Theme) != nil {
		return Default(), nil
	}
	if s.CodeBlock == "" {
		s.CodeBlock = CodeBlockCompact
	} else if ValidateCodeBlock(s.CodeBlock) != nil {
		return Default(), nil
	}
	return s, nil
}

// Save 校验后走 atomic.Write 落盘；失败保留旧文件并把错误交给调用方。
func Save(appData string, s Settings) error {
	if err := Validate(s.Theme); err != nil {
		return err
	}
	if err := ValidateCodeBlock(s.CodeBlock); err != nil {
		return err
	}
	data, err := json.Marshal(s)
	if err != nil {
		return fmt.Errorf("settings: encode: %w", err)
	}
	if err := os.MkdirAll(appData, 0o755); err != nil {
		return fmt.Errorf("settings: create dir: %w", err)
	}
	if err := writeSettingsFile(Path(appData), data); err != nil {
		return fmt.Errorf("settings: save: %w", err)
	}
	return nil
}
