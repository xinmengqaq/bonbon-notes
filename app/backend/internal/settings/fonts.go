package settings

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"

	"tangzhi/internal/atomic"
)

// Fonts 只记录预设标识，实际字体栈由界面管理。
type Fonts struct {
	Body string `json:"body"`
	Code string `json:"code"`
}

func (f Fonts) valid() bool {
	switch f.Body {
	case "system", "theme", "yahei", "song", "kai":
	default:
		return false
	}
	return f.Code == "jetbrains" || f.Code == "consolas" || f.Code == "courier"
}

func readFonts(path string) (Fonts, []byte, error) {
	data, err := os.ReadFile(path)
	if errors.Is(err, fs.ErrNotExist) {
		return Fonts{Body: "system", Code: "jetbrains"}, nil, nil
	}
	if err != nil {
		return Fonts{}, nil, fmt.Errorf("settings: read fonts: %w", err)
	}
	var f Fonts
	if err := json.Unmarshal(data, &f); err != nil {
		return Fonts{}, nil, fmt.Errorf("settings: decode fonts: %w", err)
	}
	if !f.valid() {
		return Fonts{}, nil, errors.New("settings: unsupported stored fonts")
	}
	return f, data, nil
}

func LoadFonts(appData string) (Fonts, error) {
	f, _, err := readFonts(filepath.Join(appData, "fonts.json"))
	return f, err
}

func SaveFonts(appData string, previous, next Fonts) error {
	if !next.valid() {
		return errors.New("settings: invalid fonts")
	}
	path := filepath.Join(appData, "fonts.json")
	current, original, err := readFonts(path)
	if err != nil {
		return err
	}
	changed := errors.New("settings: fonts changed externally")
	if current != previous {
		return changed
	}
	data, err := json.Marshal(next)
	if err != nil {
		return fmt.Errorf("settings: encode fonts: %w", err)
	}
	if original == nil {
		if err := os.MkdirAll(appData, 0o755); err != nil {
			return fmt.Errorf("settings: create font directory: %w", err)
		}
		_, err = atomic.WriteNew(path, data)
	} else {
		_, err = atomic.WriteIf(path, data, func() error {
			latest, err := os.ReadFile(path)
			if err != nil {
				return fmt.Errorf("settings: recheck fonts: %w", err)
			}
			if !bytes.Equal(original, latest) {
				return changed
			}
			return nil
		})
	}
	if err != nil {
		return fmt.Errorf("settings: save fonts: %w", err)
	}
	return nil
}
