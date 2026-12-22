package library

import (
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"
)

// walkDir 测试可替换它注入目录枚举失败；正常构建就是 filepath.WalkDir。
var walkDir = filepath.WalkDir

// Dirs 递归枚举库内目录，返回相对库根的正斜杠路径（不含库根自身，已排序）。
// 排除规则与 Scan 一致：只有库根的直接子目录命中应用目录名单时跳过，嵌套同名目录归用户；
// 枚举不完整（根不在、不是目录或任一子目录读不了）必须报错，不能当成没有目录。
func Dirs(root string) ([]string, error) {
	info, err := os.Stat(root)
	if err != nil || !info.IsDir() {
		return nil, ErrUnavailable
	}
	dirs := []string{}
	err = walkDir(root, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if p == root || !d.IsDir() {
			return nil
		}
		rel, err := filepath.Rel(root, p)
		if err != nil {
			return err
		}
		relSlash := filepath.ToSlash(rel)
		if !strings.Contains(relSlash, "/") && ours[d.Name()] {
			return filepath.SkipDir
		}
		dirs = append(dirs, relSlash)
		return nil
	})
	if err != nil {
		return nil, err
	}
	slices.Sort(dirs)
	return dirs, nil
}

// IsAppPath 判断库根相对路径是否是应用内部目录或位于其下。只认库根的直接子目录名
// （与应用目录名单一致，按 Windows 习惯不区分大小写）；嵌套同名目录属于用户内容。
func IsAppPath(rel string) bool {
	clean := path.Clean(strings.ReplaceAll(rel, `\`, "/"))
	if clean == "." || clean == "" || strings.HasPrefix(clean, "/") || clean == ".." || strings.HasPrefix(clean, "../") {
		return false
	}
	first, _, _ := strings.Cut(clean, "/")
	return ours[strings.ToLower(first)]
}
