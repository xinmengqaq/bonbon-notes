//go:build !windows

package service

import (
	"os"
	"path/filepath"
	"sync"
	"testing"
)

func lockFileExclusive(t *testing.T, path string) func() {
	t.Helper()
	if err := os.Chmod(path, 0); err != nil {
		t.Fatal(err)
	}
	var once sync.Once
	unlock := func() { once.Do(func() { _ = os.Chmod(path, 0o666) }) }
	t.Cleanup(unlock)
	return unlock
}

func lockConfigFile(t *testing.T, appData string) func() {
	t.Helper()
	return lockFileExclusive(t, filepath.Join(appData, "config.json"))
}

func makeConfigSaveFail(t *testing.T, appData string) func() {
	t.Helper()
	if err := os.Chmod(appData, 0o555); err != nil {
		t.Fatal(err)
	}
	var once sync.Once
	restore := func() { once.Do(func() { _ = os.Chmod(appData, 0o755) }) }
	t.Cleanup(restore)
	return restore
}
