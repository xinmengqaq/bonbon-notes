package logx

import (
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"testing"
)

// 日志不记报错原文：原文里的文件名就是笔记标题。
// 像 stylelint 守「颜色零裸写」那样，这条测试守「不用带原文的字段」：
// 要记错误就用 logx.SysCode，zap.Error / zap.Errors / zap.NamedError 不许出现。
func TestNoRawErrorFields(t *testing.T) {
	_, file, _, _ := runtime.Caller(0)
	root := filepath.Join(filepath.Dir(file), "..", "..")
	raw := regexp.MustCompile(`\bzap\.(Error|Errors|NamedError)\(`)

	var hits []string
	err := filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			name := d.Name()
			if path != root && (strings.HasPrefix(name, ".") || name == "node_modules" ||
				name == "build" || name == "dist" || name == "src" || name == "docs" ||
				name == "糖纸原型" || name == "架构图") {
				return filepath.SkipDir
			}
			return nil
		}
		if !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") {
			return nil
		}
		data, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		rel, _ := filepath.Rel(root, path)
		for i, line := range strings.Split(string(data), "\n") {
			if raw.MatchString(line) {
				hits = append(hits, fmt.Sprintf("%s:%d", rel, i+1))
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(hits) > 0 {
		t.Errorf("these lines put raw error text into the log; use logx.SysCode instead:\n  %s",
			strings.Join(hits, "\n  "))
	}
}
