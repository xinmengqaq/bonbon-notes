//go:build windows

package service

import (
	"fmt"
	"os"
	"syscall"
)

// folderIdentity 返回目录对象的卷序列号与文件索引；目录被移动到回收站时不变，同一路径被替换时改变。
func folderIdentity(full string) (string, error) {
	f, err := os.Open(full)
	if err != nil {
		return "", err
	}
	defer f.Close()
	var info syscall.ByHandleFileInformation
	if err := syscall.GetFileInformationByHandle(syscall.Handle(f.Fd()), &info); err != nil {
		return "", err
	}
	return fmt.Sprintf("%d:%d:%d", info.VolumeSerialNumber, info.FileIndexHigh, info.FileIndexLow), nil
}
