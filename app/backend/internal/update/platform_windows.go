//go:build windows

package update

import (
	"fmt"

	"golang.org/x/sys/windows"
)

func currentOS() (string, string) {
	major, minor, build := windows.RtlGetNtVersionNumbers()
	return windowsVersionName(major, minor, build), fmt.Sprintf("%d.%d.%d", major, minor, build)
}
