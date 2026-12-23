package service

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path"
	"path/filepath"

	"go.uber.org/zap"

	"tangzhi/internal/library"
	"tangzhi/internal/logx"
	"tangzhi/internal/note"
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
