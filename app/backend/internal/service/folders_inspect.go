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
	"strings"

	"tangzhi/internal/library"
)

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
