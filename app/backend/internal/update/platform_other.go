//go:build !windows

package update

import "runtime"

func currentOS() (string, string) {
	return runtime.GOOS, ""
}
