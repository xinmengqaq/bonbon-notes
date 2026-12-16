//go:build windows

package atomic

import (
	"os"
	"syscall"
)

// placeNew 用 MoveFileW（等价于不启用 REPLACE_EXISTING / COPY_ALLOWED 的 MoveFileEx）落位：
// 目标已存在或跨卷时失败，不覆盖也不复制；错误保留 syscall.Errno，errors.Is(err, fs.ErrExist) 仍成立。
func placeNew(src, dst string) error {
	from, err := syscall.UTF16PtrFromString(src)
	if err != nil {
		return &os.LinkError{Op: "rename", Old: src, New: dst, Err: err}
	}
	to, err := syscall.UTF16PtrFromString(dst)
	if err != nil {
		return &os.LinkError{Op: "rename", Old: src, New: dst, Err: err}
	}
	if err := syscall.MoveFile(from, to); err != nil {
		return &os.LinkError{Op: "rename", Old: src, New: dst, Err: err}
	}
	return nil
}
