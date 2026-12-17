// Package library 是库根和其中的 md 文件；单个 md 的内容归 note。
package library

import (
	"errors"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"strings"
)

// ErrUnavailable 表示库根不在或不是文件夹；不要当成空库，否则用户会以为笔记丢了。
var ErrUnavailable = errors.New("library: the root is unavailable")

// ours 是应用自己的目录，Scan 扫描时整棵跳过；旧布局目录继续跳过，旧库里的附件不列成笔记。
var ours = map[string]bool{
	AppDir:           true,
	LegacyCoversDir:  true,
	LegacyMediaDir:   true,
	LegacyStagedDir:  true,
	LegacyJournalDir: true,
}

func Scan(root string) ([]string, error) {
	info, err := os.Stat(root)
	if err != nil || !info.IsDir() {
		return nil, ErrUnavailable
	}
	var rels []string
	err = filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			name := d.Name()
			if p != root && ours[name] {
				return filepath.SkipDir
			}
			return nil
		}
		if !strings.EqualFold(filepath.Ext(p), ".md") {
			return nil
		}
		rel, err := filepath.Rel(root, p)
		if err != nil {
			return err
		}
		rels = append(rels, filepath.ToSlash(rel))
		return nil
	})
	if err != nil {
		return nil, err
	}
	return rels, nil
}

// TakenIn 用 dir 目录项的小写名字集合判断候选是否已被占用；目录也算占用。
// candidate 是相对库根的斜杠路径，只比较文件名。读不了 dir 必须报错：
// 当成没占用会挑一个已存在的名字，随后的写入就会盖掉别人的文件。
func TakenIn(root, dir string) (func(candidate string) bool, error) {
	entries, err := os.ReadDir(filepath.Join(root, filepath.FromSlash(dir)))
	if err != nil {
		return nil, err
	}
	taken := make(map[string]bool, len(entries))
	for _, ent := range entries {
		// 大小写算同一个名字：Windows 上那本来就是同一个文件。
		taken[strings.ToLower(ent.Name())] = true
	}
	return func(candidate string) bool {
		return taken[strings.ToLower(path.Base(candidate))]
	}, nil
}
