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

// 编辑器宽度独立存 editor.json，不扩展受保护的 settings.json 契约。
// 取值是纸面宽度 px；缺失、损坏或未知值回退默认并保留原文件。
const (
	DefaultEditorWidth = 856
	MinEditorWidth     = 480
	MaxEditorWidth     = 16384
)

type editorWidthFile struct {
	Width int `json:"width"`
}

var (
	ErrInvalidEditorWidth = errors.New("settings: invalid editor width")

	readEditorWidthFile  = os.ReadFile
	writeEditorWidthFile = atomic.Write
)

func EditorWidthPath(appData string) string {
	return filepath.Join(appData, "editor.json")
}

func ValidateEditorWidth(width int) error {
	if width < MinEditorWidth || width > MaxEditorWidth {
		return fmt.Errorf("%w: %d", ErrInvalidEditorWidth, width)
	}
	return nil
}

func LoadEditorWidth(appData string) (int, error) {
	data, err := readEditorWidthFile(EditorWidthPath(appData))
	if errors.Is(err, fs.ErrNotExist) {
		return DefaultEditorWidth, nil
	}
	if err != nil {
		return DefaultEditorWidth, fmt.Errorf("settings: read editor width: %w", err)
	}
	var file editorWidthFile
	if err := json.Unmarshal(data, &file); err != nil || ValidateEditorWidth(file.Width) != nil {
		return DefaultEditorWidth, nil
	}
	return file.Width, nil
}

func SaveEditorWidth(appData string, width int) error {
	if err := ValidateEditorWidth(width); err != nil {
		return err
	}
	data, err := json.Marshal(editorWidthFile{Width: width})
	if err != nil {
		return fmt.Errorf("settings: encode editor width: %w", err)
	}
	if err := os.MkdirAll(appData, 0o755); err != nil {
		return fmt.Errorf("settings: create editor width dir: %w", err)
	}
	if err := writeEditorWidthFile(EditorWidthPath(appData), data); err != nil {
		return fmt.Errorf("settings: save editor width: %w", err)
	}
	return nil
}
