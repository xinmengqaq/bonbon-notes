package update

import (
	"runtime"
	"strconv"
)

// CurrentPlatform 检测当前运行环境的系统版本与架构；Windows 版本用来显示，
// 架构用来匹配发布包里对应的安装包。
func CurrentPlatform() PlatformInfo {
	name, version := currentOS()
	return PlatformInfo{OS: name, Version: version, Arch: runtime.GOARCH}
}

// windowsVersionName 按 NT 版本号命名；Windows 11 与 10 都报 10.0，只能靠 build 分辨。
func windowsVersionName(major, minor, build uint32) string {
	switch {
	case major == 10 && build >= 22000:
		return "Windows 11"
	case major == 10:
		return "Windows 10"
	case major == 6 && minor == 3:
		return "Windows 8.1"
	case major == 6 && minor == 2:
		return "Windows 8"
	case major == 6 && minor == 1:
		return "Windows 7"
	case major == 6 && minor == 0:
		return "Windows Vista"
	case major == 5 && minor == 1:
		return "Windows XP"
	default:
		return "Windows " + strconv.FormatUint(uint64(major), 10) + "." + strconv.FormatUint(uint64(minor), 10)
	}
}
