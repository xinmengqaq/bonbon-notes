//go:build !windows

package atomic

import (
	"errors"
	"io/fs"
	"os"
)

// placeNew 用硬链接做原子“目标不存在才创建”，随后移除 src；两者必须同卷。
func placeNew(src, dst string) error {
	if err := os.Link(src, dst); err != nil {
		if errors.Is(err, fs.ErrExist) {
			return &os.LinkError{Op: "link", Old: src, New: dst, Err: fs.ErrExist}
		}
		return err
	}
	// 目标已经完整落位；源文件删不掉只是多一份同内容残留，由调用方或 Sweep 清理。
	_ = os.Remove(src)
	return nil
}
