//go:build windows

package service

import (
	"os"
	"path/filepath"
	"sync"
	"syscall"
	"testing"
)

// lockFileExclusive 用不共享的句柄占住文件，让随后对它的读取或 Stat 失败，而原文件保持不变。
func lockFileExclusive(t *testing.T, path string) func() {
	t.Helper()
	p, err := syscall.UTF16PtrFromString(path)
	if err != nil {
		t.Fatal(err)
	}
	h, err := syscall.CreateFile(p, syscall.GENERIC_READ, 0, nil, syscall.OPEN_EXISTING, syscall.FILE_ATTRIBUTE_NORMAL, 0)
	if err != nil {
		t.Fatal(err)
	}
	var once sync.Once
	unlock := func() { once.Do(func() { _ = syscall.CloseHandle(h) }) }
	t.Cleanup(unlock)
	return unlock
}

// lockConfigFile 用不共享的句柄占住 config.json，让 boot.Load 读取失败而原文件保持不变。
func lockConfigFile(t *testing.T, appData string) func() {
	t.Helper()
	return lockFileExclusive(t, filepath.Join(appData, "config.json"))
}

// makeConfigSaveFail 把 config.json 设为只读：Load 仍可读，atomic.Write 替换目标时失败。
func makeConfigSaveFail(t *testing.T, appData string) func() {
	t.Helper()
	path := filepath.Join(appData, "config.json")
	if err := os.Chmod(path, 0o444); err != nil {
		t.Fatal(err)
	}
	var once sync.Once
	restore := func() { once.Do(func() { _ = os.Chmod(path, 0o666) }) }
	t.Cleanup(restore)
	return restore
}
