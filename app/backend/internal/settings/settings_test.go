package settings

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"testing"
)

func TestLoadMissingReturnsDefault(t *testing.T) {
	appData := t.TempDir()
	got, err := Load(appData)
	if err != nil || got.Theme != ThemeDefault || got.CodeBlock != CodeBlockCompact {
		t.Fatalf("Load() = %+v, %v, want default settings", got, err)
	}
	if _, err := os.Stat(Path(appData)); !errors.Is(err, fs.ErrNotExist) {
		t.Errorf("Load created a settings file: %v", err)
	}
}

func TestLoadLegacyThemeOnlyDefaultsCodeBlockCompact(t *testing.T) {
	appData := t.TempDir()
	content := `{"theme":"blossom"}`
	if err := os.WriteFile(Path(appData), []byte(content), 0o666); err != nil {
		t.Fatal(err)
	}
	got, err := Load(appData)
	if err != nil || got.Theme != ThemeBlossom || got.CodeBlock != CodeBlockCompact {
		t.Fatalf("Load() = %+v, %v, want blossom + compact", got, err)
	}
	after, err := os.ReadFile(Path(appData))
	if err != nil || string(after) != content {
		t.Errorf("Load changed the legacy file: %q, %v", after, err)
	}
}

func TestSaveAndReloadKeepsThemeAndCodeBlock(t *testing.T) {
	appData := t.TempDir()
	if err := Save(appData, Settings{Theme: ThemeBlossom, CodeBlock: CodeBlockFull}); err != nil {
		t.Fatal(err)
	}
	got, err := Load(appData)
	if err != nil || got.Theme != ThemeBlossom || got.CodeBlock != CodeBlockFull {
		t.Fatalf("Load() = %+v, %v, want blossom + full", got, err)
	}
	if _, err := os.Stat(filepath.Join(appData, "settings.json")); err != nil {
		t.Errorf("settings file is not in appData: %v", err)
	}
}

func TestValidateRejectsUnknownThemes(t *testing.T) {
	for _, theme := range []string{"", "dark", "Default", "BLOSSOM", "default "} {
		if err := Validate(theme); !errors.Is(err, ErrInvalidTheme) {
			t.Errorf("Validate(%q) = %v, want ErrInvalidTheme", theme, err)
		}
	}
	for _, theme := range []string{ThemeDefault, ThemeBlossom} {
		if err := Validate(theme); err != nil {
			t.Errorf("Validate(%q) = %v, want nil", theme, err)
		}
	}
}

func TestValidateCodeBlockRejectsUnknownModes(t *testing.T) {
	for _, mode := range []string{"", "preview", "Compact", "FULL", "compact "} {
		if err := ValidateCodeBlock(mode); !errors.Is(err, ErrInvalidCodeBlock) {
			t.Errorf("ValidateCodeBlock(%q) = %v, want ErrInvalidCodeBlock", mode, err)
		}
	}
	for _, mode := range []string{CodeBlockCompact, CodeBlockFull} {
		if err := ValidateCodeBlock(mode); err != nil {
			t.Errorf("ValidateCodeBlock(%q) = %v, want nil", mode, err)
		}
	}
}

func TestLoadReadFailureReturnsErrorAndKeepsFile(t *testing.T) {
	appData := t.TempDir()
	content := `{"theme":"blossom","codeBlock":"full"}`
	if err := os.WriteFile(Path(appData), []byte(content), 0o666); err != nil {
		t.Fatal(err)
	}
	oldRead := readSettingsFile
	t.Cleanup(func() { readSettingsFile = oldRead })
	denied := errors.New("read denied")
	readSettingsFile = func(string) ([]byte, error) { return nil, denied }

	got, err := Load(appData)
	if !errors.Is(err, denied) {
		t.Fatalf("Load() err = %v, want read error preserved", err)
	}
	if got.Theme != ThemeDefault || got.CodeBlock != CodeBlockCompact {
		t.Errorf("Load() = %+v, want default settings with error", got)
	}
	after, err := os.ReadFile(Path(appData))
	if err != nil || string(after) != content {
		t.Errorf("read failure changed the file: %q, %v", after, err)
	}
}

func TestLoadCorruptOrUnknownFallsBackToDefault(t *testing.T) {
	for name, content := range map[string]string{
		"bad json":             `{"theme":`,
		"wrong type":           `{"theme": 1}`,
		"unknown theme":        `{"theme":"midnight"}`,
		"empty theme":          `{}`,
		"not an object":        `[]`,
		"trailing text":        `{"theme":"blossom"} x`,
		"unknown code block":   `{"theme":"blossom","codeBlock":"preview"}`,
		"non-string codeblock": `{"theme":"blossom","codeBlock":1}`,
	} {
		t.Run(name, func(t *testing.T) {
			appData := t.TempDir()
			if err := os.WriteFile(Path(appData), []byte(content), 0o666); err != nil {
				t.Fatal(err)
			}
			got, err := Load(appData)
			if err != nil || got.Theme != ThemeDefault || got.CodeBlock != CodeBlockCompact {
				t.Fatalf("Load() = %+v, %v, want default fallback", got, err)
			}
			after, err := os.ReadFile(Path(appData))
			if err != nil || string(after) != content {
				t.Errorf("Load changed the corrupt file: %q, %v", after, err)
			}
		})
	}
}

func TestSaveRejectsInvalidThemeAndKeepsFile(t *testing.T) {
	appData := t.TempDir()
	if err := Save(appData, Settings{Theme: ThemeBlossom, CodeBlock: CodeBlockCompact}); err != nil {
		t.Fatal(err)
	}
	before, err := os.ReadFile(Path(appData))
	if err != nil {
		t.Fatal(err)
	}
	if err := Save(appData, Settings{Theme: "dark", CodeBlock: CodeBlockCompact}); !errors.Is(err, ErrInvalidTheme) {
		t.Fatalf("Save(invalid) = %v, want ErrInvalidTheme", err)
	}
	after, err := os.ReadFile(Path(appData))
	if err != nil || !slices.Equal(after, before) {
		t.Errorf("invalid save changed the file: %q, %v", after, err)
	}
}

func TestSaveRejectsInvalidCodeBlockAndKeepsFile(t *testing.T) {
	appData := t.TempDir()
	if err := Save(appData, Settings{Theme: ThemeBlossom, CodeBlock: CodeBlockCompact}); err != nil {
		t.Fatal(err)
	}
	before, err := os.ReadFile(Path(appData))
	if err != nil {
		t.Fatal(err)
	}
	if err := Save(appData, Settings{Theme: ThemeBlossom, CodeBlock: "preview"}); !errors.Is(err, ErrInvalidCodeBlock) {
		t.Fatalf("Save(invalid) = %v, want ErrInvalidCodeBlock", err)
	}
	after, err := os.ReadFile(Path(appData))
	if err != nil || !slices.Equal(after, before) {
		t.Errorf("invalid save changed the file: %q, %v", after, err)
	}
}

func TestSaveFailureKeepsOldFile(t *testing.T) {
	appData := t.TempDir()
	if err := Save(appData, Settings{Theme: ThemeBlossom, CodeBlock: CodeBlockFull}); err != nil {
		t.Fatal(err)
	}
	before, err := os.ReadFile(Path(appData))
	if err != nil {
		t.Fatal(err)
	}
	oldWrite := writeSettingsFile
	t.Cleanup(func() { writeSettingsFile = oldWrite })
	writeSettingsFile = func(string, []byte) error { return errors.New("disk full") }

	if err := Save(appData, Settings{Theme: ThemeDefault, CodeBlock: CodeBlockCompact}); err == nil {
		t.Fatal("Save() must report a write failure")
	}
	after, err := os.ReadFile(Path(appData))
	if err != nil || !slices.Equal(after, before) {
		t.Errorf("failed save changed the old file: %q, %v", after, err)
	}
}
