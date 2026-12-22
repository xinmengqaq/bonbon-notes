package service

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"hash"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"runtime"
	"strings"

	"go.uber.org/zap"

	"tangzhi/internal/library"
	"tangzhi/internal/logx"
	"tangzhi/internal/note"
	"tangzhi/internal/txn"
)

var errOpenFolder = errors.New("service: cannot open the workspace folder")

// errUnsafeItem 表示目录内有不能安全核验的链接、目录联接、特殊对象或读不了的对象，整夹操作被阻止。
var errUnsafeItem = errors.New("service: folder contains an item that cannot be verified safely")

// detailError 让错误码的 detail 带出用户可懂的库根相对路径；codeOf 按 Unwrap 后的原因分类。
type detailError struct {
	err    error
	detail string
}

func (e *detailError) Error() string { return e.err.Error() }
func (e *detailError) Unwrap() error { return e.err }

func withDetail(err error, detail string) error {
	if err == nil {
		return nil
	}
	return &detailError{err: err, detail: detail}
}

// nameTakenError 表示目标名称已被占用或属于应用保留名；convert.go 用 detail 带出冲突的库根相对路径。
type nameTakenError struct {
	path string
}

func (e *nameTakenError) Error() string { return "service: the name is already taken: " + e.path }

// RevealItemInput 是 RevealItem 的入参：库根相对路径（库内已存在对象）与发起时的库代际。
type RevealItemInput struct {
	Path string `json:"path"`
	Gen  uint64 `json:"gen"`
}

// OpenWorkspaceFolderInput 是 OpenWorkspaceFolder 的入参：只带发起时的库代际，不接收前端路径。
type OpenWorkspaceFolderInput struct {
	Gen uint64 `json:"gen"`
}

// RevealItem 在系统文件管理器中定位库内已存在对象；只读，不写盘。
func (s *Service) RevealItem(in RevealItemInput) Result {
	return wrap("RevealItem", func() (any, error) { return s.revealItem(in) })
}

// OpenWorkspaceFolder 用系统文件管理器打开当前库根目录；只读，不写盘。
func (s *Service) OpenWorkspaceFolder(in OpenWorkspaceFolderInput) Result {
	return wrap("OpenWorkspaceFolder", func() (any, error) { return s.openWorkspaceFolder(in) })
}

func (s *Service) revealItem(in RevealItemInput) (any, error) {
	tok := s.captureRoot()
	s.saveMu.Lock()
	full, err := s.revealPath(tok, in)
	s.saveMu.Unlock()
	if err != nil {
		return nil, err
	}
	showInFolder(full)
	return nil, nil
}

// revealPath 在持有 saveMu 时核对请求所属库根与代际，返回库内已存在对象的完整路径。
// 应用内部目录及其任一链接/目录联接别名都不允许定位，范围由 library 的应用目录规则决定。
func (s *Service) revealPath(tok rootToken, in RevealItemInput) (string, error) {
	root, err := s.checkedRoot(tok, in.Gen)
	if err != nil {
		return "", err
	}
	return localPath(root, in.Path)
}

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

// ListFoldersInput 是 ListFolders 的入参：只带发起时的库代际。
type ListFoldersInput struct {
	Gen uint64 `json:"gen"`
}

// ListFoldersData 是 ListFolders 的返回数据：库根相对目录列表（不含库根自身，排除应用内部目录）。
type ListFoldersData struct {
	Dirs []string `json:"dirs"`
}

// ListFolders 返回当前库的可信目录枚举；只读，不写盘。
func (s *Service) ListFolders(in ListFoldersInput) Result {
	return wrap("ListFolders", func() (any, error) { return s.listFolders(in) })
}

func (s *Service) listFolders(in ListFoldersInput) (any, error) {
	tok := s.captureRoot()
	s.saveMu.Lock()
	defer s.saveMu.Unlock()
	root, err := s.checkedRoot(tok, in.Gen)
	if err != nil {
		return nil, err
	}
	dirs, err := library.Dirs(root)
	if err != nil {
		return nil, readError(err)
	}
	return ListFoldersData{Dirs: dirs}, nil
}

// CreateFolderInput 是 CreateFolder 的入参：父目录（库根相对路径，空串或 "." 表示库根）、
// 新目录名称与发起时的库代际。
type CreateFolderInput struct {
	Parent string `json:"parent"`
	Name   string `json:"name"`
	Gen    uint64 `json:"gen"`
}

// CreateFolderData 是 CreateFolder 的返回数据：实际创建的目录（清理后的名称）库根相对路径。
type CreateFolderData struct {
	Path string `json:"path"`
}

// CreateFolder 在已有父目录下按名称新建一个空文件夹；名称走 C1 的 CleanTitle，重名返回 1005。
func (s *Service) CreateFolder(in CreateFolderInput) Result {
	return wrap("CreateFolder", func() (any, error) { return s.createFolder(in) })
}

func (s *Service) createFolder(in CreateFolderInput) (any, error) {
	tok := s.captureRoot()
	syncPoint("CreateFolder:captured")
	stem, err := note.CleanTitle(in.Name)
	if err != nil {
		return nil, err
	}
	s.saveMu.Lock()
	defer s.saveMu.Unlock()
	root, err := s.currentRootForToken(tok)
	if err != nil {
		return nil, err
	}
	if in.Gen == 0 || in.Gen != tok.gen {
		return nil, errStaleRoot
	}
	parentRel, parentFull, err := resolveDir(root, in.Parent)
	if err != nil {
		return nil, err
	}
	rel := path.Join(parentRel, stem)
	// 库根下的应用目录名由应用保留，即使目录还没建出来也不能让用户占用。
	if library.IsAppPath(rel) {
		return nil, &nameTakenError{path: rel}
	}
	taken, err := library.TakenIn(root, parentRel)
	if err != nil {
		return nil, readError(err)
	}
	if taken(stem) {
		return nil, &nameTakenError{path: rel}
	}
	syncPoint("CreateFolder:before-mkdir")
	if err := os.Mkdir(filepath.Join(parentFull, stem), 0o755); err != nil {
		switch {
		case errors.Is(err, fs.ErrExist):
			return nil, &nameTakenError{path: rel}
		case errors.Is(err, fs.ErrNotExist):
			return nil, errNoteNotFound
		default:
			return nil, writeError(err)
		}
	}
	logx.For(logx.Store).Debug("CreatedFolder", zap.String("path", rel))
	return CreateFolderData{Path: rel}, nil
}

// checkedRoot 在持有 saveMu 时核对请求发起时的库根与请求代际，并确认库根路径当前仍是文件夹。
// 两个只读入口共用这套核对；没有库根按目标失效处理，库根路径不可用返回读取失败。
func (s *Service) checkedRoot(tok rootToken, gen uint64) (string, error) {
	root, err := s.currentRootForToken(tok)
	if errors.Is(err, errNoRoot) {
		return "", errNoteNotFound
	}
	if err != nil {
		return "", err
	}
	if gen == 0 || gen != tok.gen {
		return "", errStaleRoot
	}
	info, err := os.Stat(root)
	if err != nil {
		return "", readError(err)
	}
	if !info.IsDir() {
		return "", library.ErrUnavailable
	}
	return root, nil
}

// localPath 把库根相对路径解析成库内已存在对象的完整路径（按磁盘实际大小写）。
// 归一化为库根自身、越出库根、指向应用内部目录、链接循环或过深都按目标失效，不存在/读失败由 resolveInRoot 区分。
func localPath(root, rel string) (string, error) {
	res, err := resolveInRoot(root, rel)
	if err != nil {
		return "", err
	}
	if res.rel == "." {
		return "", errNoteNotFound
	}
	return filepath.Join(root, filepath.FromSlash(res.rel)), nil
}

// InspectFolderInput 是 InspectFolder 的入参：库根相对目录路径与发起时的库代际。
type InspectFolderInput struct {
	Path string `json:"path"`
	Gen  uint64 `json:"gen"`
}

// InspectFolderData 是 InspectFolder 的返回数据：递归包含的笔记、其他文件、子文件夹数量与内容指纹。
type InspectFolderData struct {
	Notes       int    `json:"notes"`
	OtherFiles  int    `json:"otherFiles"`
	Subfolders  int    `json:"subfolders"`
	Fingerprint string `json:"fingerprint"`
}

// InspectFolder 只读核对文件夹三类数量与内容指纹；锁内核对库根、代际与目录安全边界。
func (s *Service) InspectFolder(in InspectFolderInput) Result {
	return wrap("InspectFolder", func() (any, error) { return s.inspectFolder(in) })
}

func (s *Service) inspectFolder(in InspectFolderInput) (any, error) {
	tok := s.captureRoot()
	syncPoint("InspectFolder:captured")
	s.saveMu.Lock()
	defer s.saveMu.Unlock()
	root, err := s.checkedRoot(tok, in.Gen)
	if err != nil {
		return nil, err
	}
	rel, full, err := resolveFolderNoLink(root, in.Path)
	if err != nil {
		return nil, folderPathError(in.Path, err)
	}
	scan, err := scanFolder(full, rel)
	if err != nil {
		return nil, folderScanError(rel, err)
	}
	return InspectFolderData{
		Notes:       scan.notes,
		OtherFiles:  scan.otherFiles,
		Subfolders:  scan.subfolders,
		Fingerprint: scan.fingerprint,
	}, nil
}

// folderScan 是一次完整目录核验的结果：三类数量、含目录对象身份的确认指纹、仅内容结构的树指纹与夹内笔记路径。
type folderScan struct {
	notes       int
	otherFiles  int
	subfolders  int
	fingerprint string
	tree        string
	noteRels    []string
	identity    string
	entries     map[string]string
}

// resolveFolderNoLink 解析库根内真实存在的文件夹，返回按磁盘实际大小写的库根相对路径与完整路径。
// 库根祖先的链接按根处理；根内任一路径分量或目标本身是符号链接/目录联接返回 errUnsafeItem，不跟随。
func resolveFolderNoLink(root, rel string) (string, string, error) {
	rootReal, err := resolveRootReal(root)
	if err != nil {
		return "", "", normalizePathError(err)
	}
	clean := filepath.Clean(filepath.FromSlash(strings.ReplaceAll(rel, `\`, "/")))
	if clean == "." || !filepath.IsLocal(clean) || library.IsAppPath(filepath.ToSlash(clean)) {
		return "", "", errNoteNotFound
	}
	segs := splitPathSegments(filepath.ToSlash(clean))
	if len(segs) == 0 {
		return "", "", errNoteNotFound
	}
	cur := rootReal
	for i, seg := range segs {
		actual, err := entryNameIn(cur, seg)
		if err != nil {
			return "", "", readError(err)
		}
		next := filepath.Join(cur, actual)
		info, err := os.Lstat(next)
		if err != nil {
			return "", "", readError(err)
		}
		_, linked, lerr := linkTargetOf(next, info)
		if lerr != nil || linked || info.Mode()&fs.ModeSymlink != 0 {
			return "", "", errUnsafeItem
		}
		if info.IsDir() {
			cur = next
			continue
		}
		if i == len(segs)-1 && info.Mode().IsRegular() {
			return "", "", errNoteNotFound
		}
		if i == len(segs)-1 {
			return "", "", errUnsafeItem
		}
		return "", "", errNoteNotFound
	}
	canonical, ok := relInside(rootReal, cur)
	if !ok || canonical == "." || library.IsAppPath(canonical) {
		return "", "", errNoteNotFound
	}
	return canonical, filepath.Join(root, filepath.FromSlash(canonical)), nil
}

// scanFolder 读取目录完整内容：计数、记录夹内 .md 路径并按条目内容/元数据与目录身份算指纹。
// 链接、目录联接、特殊对象或读不了的对象按 errUnsafeItem 阻止；读取期间内容变动按 errExternallyChanged。
func scanFolder(full, rel string) (folderScan, error) {
	isDir, err := checkRealDir(full)
	if err != nil {
		if errors.Is(err, errUnsafeItem) {
			return folderScan{}, err
		}
		return folderScan{}, readError(err)
	}
	if !isDir {
		return folderScan{}, errExternallyChanged
	}
	identity, err := folderIdentity(full)
	if err != nil {
		return folderScan{}, readError(err)
	}
	tree := sha256.New()
	scan := folderScan{identity: identity, entries: make(map[string]string)}
	if err := walkFolder(rel, "", full, tree, &scan); err != nil {
		return folderScan{}, err
	}
	identityAfter, err := folderIdentity(full)
	if err != nil {
		return folderScan{}, errExternallyChanged
	}
	isDirAfter, err := checkRealDir(full)
	if err != nil || !isDirAfter {
		return folderScan{}, errExternallyChanged
	}
	if identityAfter != identity {
		return folderScan{}, errExternallyChanged
	}
	scan.tree = hex.EncodeToString(tree.Sum(nil))
	confirm := sha256.Sum256([]byte("tz-folder-v1\n" + identity + "\n" + scan.tree))
	scan.fingerprint = hex.EncodeToString(confirm[:])
	return scan, nil
}

// checkRealDir 只看路径本身而不跟随链接：返回是否为普通目录；链接、目录联接或特殊对象按 errUnsafeItem。
func checkRealDir(full string) (bool, error) {
	info, err := os.Lstat(full)
	if err != nil {
		return false, err
	}
	_, linked, lerr := linkTargetOf(full, info)
	if lerr != nil || linked || info.Mode()&fs.ModeSymlink != 0 {
		return false, errUnsafeItem
	}
	if info.IsDir() {
		return true, nil
	}
	if info.Mode().IsRegular() {
		return false, nil
	}
	return false, errUnsafeItem
}

// walkFolder 递归核验目录：每个条目 Lstat 不跟随链接，普通文件走同一套快照读取核对内容摘要与可读性。
func walkFolder(rel, subRel, full string, tree hash.Hash, scan *folderScan) error {
	entries, err := os.ReadDir(full)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return errExternallyChanged
		}
		if subRel == "" {
			return readError(err)
		}
		return errUnsafeItem
	}
	for _, ent := range entries {
		name := ent.Name()
		childSub := name
		if subRel != "" {
			childSub = subRel + "/" + name
		}
		childFull := filepath.Join(full, name)
		info, err := os.Lstat(childFull)
		if err != nil {
			if errors.Is(err, fs.ErrNotExist) {
				return errExternallyChanged
			}
			return errUnsafeItem
		}
		_, linked, lerr := linkTargetOf(childFull, info)
		if lerr != nil || linked || info.Mode()&fs.ModeSymlink != 0 {
			return errUnsafeItem
		}
		if info.IsDir() {
			scan.subfolders++
			fmt.Fprintf(tree, "d\t%s\n", childSub)
			scan.entries[childSub] = "d"
			if err := walkFolder(rel, childSub, childFull, tree, scan); err != nil {
				return err
			}
			continue
		}
		if !info.Mode().IsRegular() {
			return errUnsafeItem
		}
		snap, err := snapshotFile(childFull)
		if err != nil {
			if errors.Is(err, errExternallyChanged) || errors.Is(err, fs.ErrNotExist) {
				return errExternallyChanged
			}
			return errUnsafeItem
		}
		entry := fmt.Sprintf("f\t%s\t%d\t%d\t%s", childSub, snap.info.Size(), snap.info.ModTime().UnixNano(), snap.sum)
		fmt.Fprintln(tree, entry)
		scan.entries[childSub] = entry
		if strings.EqualFold(path.Ext(name), ".md") {
			scan.notes++
			scan.noteRels = append(scan.noteRels, path.Join(rel, childSub))
		} else {
			scan.otherFiles++
		}
	}
	return nil
}

func folderPathError(input string, err error) error {
	if errors.Is(err, errUnsafeItem) {
		clean := path.Clean(strings.ReplaceAll(input, `\`, "/"))
		if clean == "" || clean == "." {
			clean = strings.ReplaceAll(input, `\`, "/")
		}
		return withDetail(err, clean)
	}
	return err
}

func folderScanError(rel string, err error) error {
	if errors.Is(err, errUnsafeItem) || errors.Is(err, errExternallyChanged) {
		return withDetail(err, rel)
	}
	return err
}

func (s *Service) openWorkspaceFolder(in OpenWorkspaceFolderInput) (any, error) {
	tok := s.captureRoot()
	s.saveMu.Lock()
	root, err := s.checkedRoot(tok, in.Gen)
	s.saveMu.Unlock()
	if err != nil {
		return nil, err
	}
	if err := openInstaller(root); err != nil {
		return nil, fmt.Errorf("%w: %w", errOpenFolder, err)
	}
	return nil, nil
}

// RenameFolderInput 是 RenameFolder 的入参：库根相对目录路径、新名称、确认指纹与发起时的库代际。
type RenameFolderInput struct {
	Path        string `json:"path"`
	Name        string `json:"name"`
	Fingerprint string `json:"fingerprint"`
	Gen         uint64 `json:"gen"`
}

// RenameFolderData 是 RenameFolder 的返回数据：文件夹旧/新路径与每篇夹内笔记的旧/新路径和更新后的 Note。
type RenameFolderData struct {
	Moved []MovedItem `json:"moved"`
}

// renameTxnCommit 固定 id 的事务提交入口；测试替换它注入回滚/失败，正常构建直接调用 txn.Commit。
var renameTxnCommit = func(tx *txn.Tx) ([]string, map[string]int64, error) {
	return tx.Commit()
}

// RenameFolder 在同深度重命名文件夹：先核验确认指纹并固定夹内无显式 id 笔记的 id（同一事务），再改目录名；
// 有外部笔记引用夹内资源或目录不安全时整夹不动。
func (s *Service) RenameFolder(in RenameFolderInput) Result {
	return wrap("RenameFolder", func() (any, error) { return s.renameFolder(in) })
}

func (s *Service) renameFolder(in RenameFolderInput) (any, error) {
	stem, err := note.CleanTitle(in.Name)
	if err != nil {
		return nil, err
	}
	tok := s.captureRoot()
	syncPoint("RenameFolder:captured")
	s.saveMu.Lock()
	defer s.saveMu.Unlock()
	root, err := s.currentRootForToken(tok)
	if err != nil {
		return nil, err
	}
	if in.Gen == 0 || in.Gen != tok.gen {
		return nil, errStaleRoot
	}
	if in.Fingerprint == "" {
		return nil, errNoteNotFound
	}
	rel, full, err := resolveFolderNoLink(root, in.Path)
	if err != nil {
		return nil, folderPathError(in.Path, err)
	}
	scan, err := scanFolder(full, rel)
	if err != nil {
		return nil, folderScanError(rel, err)
	}
	if scan.fingerprint != in.Fingerprint {
		return nil, withDetail(errExternallyChanged, rel)
	}
	oldBase := path.Base(rel)
	if strings.EqualFold(stem, oldBase) {
		return RenameFolderData{Moved: []MovedItem{{Kind: "folder", From: rel, To: rel, NoOp: true}}}, nil
	}
	parent := cleanRelSlash(path.Dir(rel))
	newRel := path.Join(parent, stem)
	if library.IsAppPath(newRel) {
		return nil, &nameTakenError{path: newRel}
	}
	taken, err := library.TakenIn(root, parent)
	if err != nil {
		return nil, readError(err)
	}
	if taken(newRel) {
		return nil, &nameTakenError{path: newRel}
	}
	externalRefs, err := s.externalNotesReferencing(root, []string{rel}, nil)
	if err != nil {
		return nil, err
	}
	if len(externalRefs) > 0 {
		return nil, referenceBlockedError(externalRefs)
	}

	type renameInner struct {
		oldRel  string
		newRel  string
		loaded  loadedNote
		content note.Note
		out     []byte
		write   bool
	}
	indexed := s.indexedIDs(root)
	inners := make([]*renameInner, 0, len(scan.noteRels))
	for _, oldInner := range scan.noteRels {
		loaded, err := loadNoteAt(root, oldInner)
		if err != nil {
			return nil, err
		}
		if id, ok := indexed[oldInner]; ok && id != loaded.note.ID {
			return nil, errExternallyChanged
		}
		newInner := path.Join(newRel, relRest(oldInner, rel))
		item := &renameInner{oldRel: oldInner, newRel: newInner, loaded: loaded, content: loaded.note}
		if loaded.note.ID == note.DerivedID(oldInner) {
			out, err := note.Render(loaded.note)
			if err != nil {
				return nil, err
			}
			item.out = out
			item.write = true
		}
		inners = append(inners, item)
	}
	// 先在一个事务里固定 id：目录改名后派生 id 会随路径变化，页签与草稿按同一身份迁移。
	tx := txn.Begin(root)
	for _, inner := range inners {
		if inner.write {
			tx.Replace(inner.oldRel, inner.out, inner.loaded.sum)
		}
	}
	syncPoint("RenameFolder:before-commit")
	if err := verifyFolderUnchanged(full, rel, scan.fingerprint); err != nil {
		return nil, err
	}
	superseded, mtimes, err := renameTxnCommit(tx)
	if err != nil {
		return nil, err
	}
	dropSuperseded(superseded)
	rememberPinned := func() {
		for _, inner := range inners {
			if !inner.write {
				continue
			}
			n := inner.content
			n.Path = inner.oldRel
			n.Title = note.Title(inner.oldRel)
			n.MTime = mtimes[inner.oldRel]
			s.rememberOwn(root, inner.oldRel, n, len(inner.out))
		}
	}
	newFull := filepath.Join(root, filepath.FromSlash(newRel))
	syncPoint("RenameFolder:before-rename")
	after, err := rescanFolder(full, rel)
	if err != nil {
		rememberPinned()
		return nil, err
	}
	allowed := make(map[string]bool, len(inners))
	for _, inner := range inners {
		if inner.write {
			allowed[relRest(inner.oldRel, rel)] = true
		}
	}
	if !sameFolderExcept(scan, after, allowed) {
		rememberPinned()
		return nil, withDetail(errExternallyChanged, rel)
	}
	if err := moveDir(full, newFull); err != nil {
		// id 已固定但目录名未变：更新旧路径的自写基线，避免下一轮把本次写入误报成外部改动。
		rememberPinned()
		if errors.Is(err, fs.ErrExist) {
			return nil, &nameTakenError{path: newRel}
		}
		return nil, writeError(err)
	}
	moved := make([]MovedItem, 0, 1+len(inners))
	moved = append(moved, MovedItem{Kind: "folder", From: rel, To: newRel})
	log := logx.For(logx.Store)
	for _, inner := range inners {
		n := inner.content
		n.Path = inner.newRel
		n.Title = note.Title(inner.newRel)
		size := len(inner.loaded.data)
		if inner.write {
			n.MTime = mtimes[inner.oldRel]
			size = len(inner.out)
		} else {
			n.MTime = inner.loaded.info.ModTime().UnixMilli()
		}
		s.recordMovedNote(root, n.ID, inner.oldRel, inner.newRel, n, size)
		log.Debug("Moved", zap.String("id", n.ID), zap.String("path", inner.newRel), zap.Int("size", size))
		result := n
		moved = append(moved, MovedItem{Kind: "note", ID: n.ID, From: inner.oldRel, To: inner.newRel, Note: &result})
	}
	return RenameFolderData{Moved: moved}, nil
}
