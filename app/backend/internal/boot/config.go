package boot

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"slices"

	"tangzhi/internal/atomic"
)

// Config 是应用启动状态，放在 %AppData%，不进笔记库。
// Root 是当前启用的库根；Pending 是恢复失败、尚未完成恢复的库根，不自动抢 Root。
type Config struct {
	Root    string   `json:"root"`
	Pending []string `json:"pending,omitempty"`
}

var ErrCorrupted = errors.New("boot: config.json is corrupted")

// writeConfig 测试可注入保存失败，验证旧配置与待恢复入口不被破坏。
var writeConfig = atomic.Write

// readConfig 测试可注入配置读取失败；读不了时不能当成新配置覆盖旧入口。
var readConfig = os.ReadFile

func configPath(appData string) string {
	return filepath.Join(appData, "config.json")
}

// parseConfig 校验配置字段并去重；坏文件如何处置由调用方决定。
func parseConfig(data []byte) (Config, error) {
	var cfg Config
	bad := json.Unmarshal(data, &cfg)
	if bad == nil && cfg.Root != "" && !filepath.IsAbs(cfg.Root) {
		bad = errors.New("root is not an absolute path")
	}
	if bad == nil {
		for _, root := range cfg.Pending {
			if root == "" || !filepath.IsAbs(root) {
				bad = errors.New("a pending root is not an absolute path")
				break
			}
		}
	}
	if bad != nil {
		return Config{}, bad
	}
	cfg.Pending = uniqueRoots(cfg.Pending)
	return cfg, nil
}

// Load 遇到坏内容会改名成 config.json.bak 留着，按「还没选过」继续起。
func Load(appData string) (Config, error) {
	data, err := readConfig(configPath(appData))
	if errors.Is(err, fs.ErrNotExist) {
		return Config{}, nil
	}
	if err != nil {
		return Config{}, err
	}
	cfg, bad := parseConfig(data)
	if bad != nil {
		os.Rename(configPath(appData), configPath(appData)+".bak")
		return Config{}, ErrCorrupted
	}
	return cfg, nil
}

func save(appData string, cfg Config) error {
	cfg.Pending = uniqueRoots(cfg.Pending)
	data, err := json.Marshal(cfg)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(appData, 0o755); err != nil {
		return err
	}
	return writeConfig(configPath(appData), data)
}

func uniqueRoots(roots []string) []string {
	out := make([]string, 0, len(roots))
	for _, root := range roots {
		if root == "" || slices.Contains(out, root) {
			continue
		}
		out = append(out, root)
	}
	return out
}

func addPending(cfg Config, root string) Config {
	if !slices.Contains(cfg.Pending, root) {
		cfg.Pending = append(cfg.Pending, root)
	}
	return cfg
}

func removePending(cfg Config, root string) Config {
	kept := make([]string, 0, len(cfg.Pending))
	for _, p := range cfg.Pending {
		if p != root {
			kept = append(kept, p)
		}
	}
	cfg.Pending = kept
	return cfg
}

// readForUnbind 严格读取配置：坏内容不改名、不当没选过，保留原文件并让调用方拒绝继续。
func readForUnbind(appData string) (Config, bool, error) {
	data, err := readConfig(configPath(appData))
	if errors.Is(err, fs.ErrNotExist) {
		return Config{}, false, nil
	}
	if err != nil {
		return Config{}, false, err
	}
	cfg, bad := parseConfig(data)
	if bad != nil {
		return Config{}, true, fmt.Errorf("%w: %w", ErrCorrupted, bad)
	}
	return cfg, true, nil
}

func loadForChange(appData string) (Config, error) {
	cfg, err := Load(appData)
	if errors.Is(err, ErrCorrupted) {
		return Config{}, nil
	}
	if err != nil {
		return Config{}, err
	}
	return cfg, nil
}
