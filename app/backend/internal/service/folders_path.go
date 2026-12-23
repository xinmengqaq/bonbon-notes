package service

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"tangzhi/internal/library"
)

const maxLinkHops = 40

// resolvedPath 是库根内已存在对象逐段解析链接/目录联接后的结果：
// rel 是按磁盘实际大小写的库根相对路径（正斜杠，库根自身为 "."），real 是真实完整路径。
type resolvedPath struct {
	rel  string
	real string
}

// pathResolver 在已解析的真实库根内逐段解析链接与目录联接，每跳都检查目标仍在库根内且不是应用内部目录。
type pathResolver struct {
	rootReal string
	hops     int
}

// resolveInRoot 解析库根内已存在的对象（空串或 "." 为库根自身）。
// rel 返回按磁盘实际大小写的规范相对路径；越出库根、指向应用内部目录、链接循环或过深按目标失效拒绝，
// 读取失败按 readError 区分。Windows 目录联接在 Lstat 里既不是 Symlink 也不是目录，统一由 Readlink 识别，
// 不依赖 EvalSymlinks（它在库根祖先或目录联接下会解析失败）。
func resolveInRoot(root, rel string) (resolvedPath, error) {
	rootReal, err := resolveRootReal(root)
	if err != nil {
		return resolvedPath{}, err
	}
	clean := filepath.Clean(filepath.FromSlash(strings.ReplaceAll(rel, `\`, "/")))
	if clean == "." {
		info, err := os.Stat(rootReal)
		if err != nil {
			return resolvedPath{}, readError(err)
		}
		if !info.IsDir() {
			return resolvedPath{}, library.ErrUnavailable
		}
		return resolvedPath{rel: ".", real: rootReal}, nil
	}
	if !filepath.IsLocal(clean) || library.IsAppPath(filepath.ToSlash(clean)) {
		return resolvedPath{}, errNoteNotFound
	}
	r := &pathResolver{rootReal: rootReal}
	cur := rootReal
	for _, seg := range splitPathSegments(filepath.ToSlash(clean)) {
		actual, err := entryNameIn(cur, seg)
		if err != nil {
			return resolvedPath{}, readError(err)
		}
		next := filepath.Join(cur, actual)
		info, err := os.Lstat(next)
		if err != nil {
			return resolvedPath{}, readError(err)
		}
		target, linked, err := linkTargetOf(next, info)
		if err != nil {
			return resolvedPath{}, readError(err)
		}
		if !linked {
			cur = next
			continue
		}
		r.hops++
		if r.hops > maxLinkHops {
			return resolvedPath{}, errNoteNotFound
		}
		resolved, err := resolveAbsPath(resolveLinkTarget(next, target), &r.hops, r.checkInside)
		if err != nil {
			return resolvedPath{}, normalizePathError(err)
		}
		if err := r.checkInside(resolved); err != nil {
			return resolvedPath{}, err
		}
		cur = resolved
	}
	canonical, ok := relInside(rootReal, cur)
	if !ok || (canonical != "." && library.IsAppPath(canonical)) {
		return resolvedPath{}, errNoteNotFound
	}
	return resolvedPath{rel: canonical, real: cur}, nil
}

func (r *pathResolver) checkInside(real string) error {
	rel, ok := relInside(r.rootReal, real)
	if !ok {
		return errNoteNotFound
	}
	if rel != "." && library.IsAppPath(rel) {
		return errNoteNotFound
	}
	return nil
}

// resolveRootReal 返回按磁盘实际大小写并解析掉根祖先链接/目录联接后的真实库根路径。
func resolveRootReal(root string) (string, error) {
	abs, err := filepath.Abs(root)
	if err != nil {
		return "", readError(err)
	}
	hops := 0
	real, err := resolveAbsPath(abs, &hops, nil)
	if err != nil {
		return "", normalizePathError(err)
	}
	return real, nil
}

// resolveAbsPath 从卷根逐段解析一个绝对路径，返回按磁盘实际大小写的真实路径。
// 遇到符号链接或目录联接时读目标并重新从卷根解析，累计跳数上限防止循环；
// check 非空时在每个链接跳解析后检查目标是否仍符合库根约束。
func resolveAbsPath(abs string, hops *int, check func(string) error) (string, error) {
	abs, err := filepath.Abs(abs)
	if err != nil {
		return "", err
	}
	abs = filepath.Clean(abs)
	volume := filepath.VolumeName(abs)
	cur := volume + string(filepath.Separator)
	if volume == "" {
		cur = string(filepath.Separator)
	}
	for _, seg := range splitPathSegments(strings.TrimPrefix(abs, volume)) {
		actual, err := entryNameIn(cur, seg)
		if err != nil {
			return "", err
		}
		next := filepath.Join(cur, actual)
		info, err := os.Lstat(next)
		if err != nil {
			return "", err
		}
		target, linked, err := linkTargetOf(next, info)
		if err != nil {
			return "", err
		}
		if !linked {
			cur = next
			continue
		}
		*hops = *hops + 1
		if *hops > maxLinkHops {
			return "", errNoteNotFound
		}
		resolved, err := resolveAbsPath(resolveLinkTarget(next, target), hops, check)
		if err != nil {
			return "", err
		}
		if check != nil {
			if err := check(resolved); err != nil {
				return "", err
			}
		}
		cur = resolved
	}
	return cur, nil
}

// entryNameIn 在已解析的目录 cur 下按磁盘实际大小写找 seg；精确匹配优先，Windows 习惯下允许只差大小写。
func entryNameIn(cur, seg string) (string, error) {
	entries, err := os.ReadDir(cur)
	if err != nil {
		return "", err
	}
	for _, ent := range entries {
		if ent.Name() == seg {
			return ent.Name(), nil
		}
	}
	if runtime.GOOS == "windows" {
		for _, ent := range entries {
			if strings.EqualFold(ent.Name(), seg) {
				return ent.Name(), nil
			}
		}
	}
	return "", &fs.PathError{Op: "lstat", Path: filepath.Join(cur, seg), Err: fs.ErrNotExist}
}

// linkTargetOf 读取链接或目录联接目标；Windows 的目录联接在 Lstat 里既不是 Symlink 也不是目录，只能由 Readlink 识别。
func linkTargetOf(next string, info fs.FileInfo) (string, bool, error) {
	if info.Mode()&fs.ModeSymlink == 0 && runtime.GOOS != "windows" {
		return "", false, nil
	}
	target, err := os.Readlink(next)
	if err != nil {
		if info.Mode()&fs.ModeSymlink != 0 {
			return "", false, err
		}
		return "", false, nil // 普通文件或目录
	}
	return target, true, nil
}

// resolveLinkTarget 把链接目标变成绝对路径：支持相对目标、Windows 根相对目标与 \\?\ 前缀。
func resolveLinkTarget(base, target string) string {
	for _, prefix := range []string{`\\?\UNC\`, `\??\UNC\`} {
		if len(target) > len(prefix) && strings.EqualFold(target[:len(prefix)], prefix) {
			target = `\\` + target[len(prefix):]
			break
		}
	}
	for _, prefix := range []string{`\\?\`, `\??\`} {
		if len(target) > len(prefix) && strings.EqualFold(target[:len(prefix)], prefix) {
			target = target[len(prefix):]
			break
		}
	}
	if filepath.IsAbs(target) {
		return target
	}
	if volume := filepath.VolumeName(base); volume != "" && strings.HasPrefix(target, string(filepath.Separator)) {
		return filepath.Clean(volume + target)
	}
	return filepath.Join(filepath.Dir(base), target)
}

func splitPathSegments(p string) []string {
	parts := strings.Split(filepath.ToSlash(p), "/")
	segs := make([]string, 0, len(parts))
	for _, part := range parts {
		if part != "" && part != "." {
			segs = append(segs, part)
		}
	}
	return segs
}

// relInside 判断 real 是否在 rootReal 内，返回按磁盘实际大小写的正斜杠相对路径。
func relInside(rootReal, real string) (string, bool) {
	rel, err := filepath.Rel(rootReal, real)
	if err != nil || filepath.IsAbs(rel) || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return "", false
	}
	if rel == "." || rel == "" {
		return ".", true
	}
	return filepath.ToSlash(rel), true
}

func normalizePathError(err error) error {
	if err == nil || errors.Is(err, errNoteNotFound) || errors.Is(err, errReadNote) {
		return err
	}
	return readError(err)
}

// resolveDir 解析库根内已存在的目录，返回按磁盘实际大小写的库根相对路径（"." 表示库根）与真实完整路径。
// 逐段解析符号链接与目录联接；越出库根、指向应用内部目录、不存在、不是目录、循环或过深都按目标失效拒绝。
func resolveDir(root, rel string) (string, string, error) {
	res, err := resolveInRoot(root, rel)
	if err != nil {
		return "", "", err
	}
	info, err := os.Stat(res.real)
	if err != nil {
		return "", "", readError(err)
	}
	if !info.IsDir() {
		return "", "", errNoteNotFound
	}
	return res.rel, res.real, nil
}
