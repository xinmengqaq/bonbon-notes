//go:build !windows

package service

import (
	"fmt"
	"os"
)

// folderIdentity 在非 Windows 上以目录条目时间与大小近似身份；Windows 真机用卷序列号与文件索引。
func folderIdentity(full string) (string, error) {
	info, err := os.Lstat(full)
	if err != nil {
		return "", err
	}
	return fmt.Sprintf("%d:%d", info.ModTime().UnixNano(), info.Size()), nil
}
