package media

import (
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"strings"

	"tangzhi/internal/library"
)

// FileState 是库内相对路径上的普通文件状态；Inspect 只取元数据，不读正文。
type FileState struct {
	Exists bool
	MTime  int64
	Size   int64
}

// Observer 在请求到库内非内部媒体路径时调用（包括暂时不存在的路径），
// rel 是请求时通过校验的原始库内相对路径（与前端显示 URL 路径一致）；
// 供外部改动模块登记候选并跟踪外部图片出现、替换或删除；exists 只在普通文件时为 true。
type Observer func(root string, gen uint64, rel string, exists bool, mtime, size int64)

// Handler 只读服务库内按供图安全规则允许的图片文件；root 每次请求现取当前库根。
// 换库后旧请求不能读到旧根：每次读取前核对根仍未变。
func Handler(root func() string) http.Handler {
	if root == nil {
		root = func() string { return "" }
	}
	return HandlerWith(func() (string, uint64) { return root(), 0 }, nil)
}

// HandlerWith 供服务层接入当前根代际与外部媒体候选登记。
// observe 收到通过路径安全校验的非内部原始请求路径（保留大小写/别名，供前端匹配显示地址）；
// 规范真实相对路径另行复核用于拒绝目录、内部媒体、库根约束与打开文件。
func HandlerWith(current func() (string, uint64), observe Observer) http.Handler {
	if current == nil {
		current = func() (string, uint64) { return "", 0 }
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			w.Header().Set("Allow", "GET, HEAD")
			http.Error(w, http.StatusText(http.StatusMethodNotAllowed), http.StatusMethodNotAllowed)
			return
		}
		root, gen := current()
		if root == "" {
			http.NotFound(w, r)
			return
		}
		rel, ok := mediaRel(r.URL.Path)
		if !ok {
			http.NotFound(w, r)
			return
		}
		if curRoot, curGen := current(); curRoot != root || curGen != gen {
			http.NotFound(w, r)
			return
		}
		state, safe := inspect(root, rel)
		if !safe {
			http.NotFound(w, r)
			return
		}
		if observe != nil && rel != "" && state.realRel != "" &&
			!isInternalMediaRel(rel) && !isInternalMediaRel(state.realRel) {
			exists := state.exists && state.regular
			observe(root, gen, rel, exists, state.mtime, state.size)
		}
		if !state.exists || !state.regular {
			http.NotFound(w, r)
			return
		}
		if curRoot, curGen := current(); curRoot != root || curGen != gen {
			http.NotFound(w, r)
			return
		}
		f, err := openInRoot(root, state.realRel)
		if err != nil {
			http.NotFound(w, r)
			return
		}
		defer f.Close()
		info, err := f.Stat()
		if err != nil || !info.Mode().IsRegular() {
			http.NotFound(w, r)
			return
		}
		var head [16]byte
		n, readErr := f.Read(head[:])
		if readErr != nil && !errors.Is(readErr, io.EOF) {
			http.NotFound(w, r)
			return
		}
		ext, ok := Format(head[:n])
		if !ok {
			http.NotFound(w, r)
			return
		}
		if curRoot, curGen := current(); curRoot != root || curGen != gen {
			http.NotFound(w, r)
			return
		}
		if _, err := f.Seek(0, io.SeekStart); err != nil {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", contentTypeOf(ext))
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("ETag", etag(info))
		// no-cache 让浏览器每次拿 ETag 来问：同一路径换了文件时能立刻看到新图。
		w.Header().Set("Cache-Control", "no-cache")
		http.ServeContent(w, r, info.Name(), info.ModTime(), f)
	})
}

// Inspect 按供图安全规则检查库内相对路径的普通文件状态。
// ok=false 表示路径非法、越界、被拒绝或无法确认；调用方不能据此报告删除。
func Inspect(root, rel string) (FileState, bool) {
	state, ok := inspect(root, rel)
	if !ok {
		return FileState{}, false
	}
	if !state.exists || !state.regular {
		return FileState{}, true
	}
	return FileState{Exists: true, MTime: state.mtime, Size: state.size}, true
}

type inspectedFile struct {
	exists  bool
	regular bool
	// realRel 是解析符号链接后相对真实库根的规范路径，只用于拒绝/内部媒体复核与打开；
	// 候选登记与事件路径保留请求原始 rel，保证与前端显示地址一致。
	realRel string
	mtime   int64
	size    int64
}

// inspect 规范化校验相对路径、解析真实路径（含符号链接）并核对仍在库根内；不读正文。
func inspect(root, rel string) (inspectedFile, bool) {
	if root == "" || !validMediaRel(rel) {
		return inspectedFile{}, false
	}
	realRoot, err := filepath.EvalSymlinks(root)
	if err != nil {
		return inspectedFile{}, false
	}
	realRoot, err = filepath.Abs(realRoot)
	if err != nil {
		return inspectedFile{}, false
	}
	full := filepath.Join(realRoot, filepath.FromSlash(rel))
	real, err := filepath.EvalSymlinks(full)
	if err == nil {
		real, err = filepath.Abs(real)
		if err != nil || !insidePath(realRoot, real) {
			return inspectedFile{}, false
		}
		canonical, ok := relativeMediaRel(realRoot, real)
		if !ok {
			return inspectedFile{}, false
		}
		info, statErr := os.Stat(real)
		if statErr != nil {
			if errors.Is(statErr, fs.ErrNotExist) {
				return inspectedFile{exists: false, realRel: canonical}, true
			}
			return inspectedFile{}, false
		}
		return inspectedFile{
			exists:  true,
			regular: info.Mode().IsRegular(),
			realRel: canonical,
			mtime:   info.ModTime().UnixMilli(),
			size:    info.Size(),
		}, true
	}
	if !errors.Is(err, fs.ErrNotExist) {
		return inspectedFile{}, false
	}
	canonical, ok := missingMediaRel(realRoot, rel)
	if !ok {
		return inspectedFile{}, false
	}
	return inspectedFile{exists: false, realRel: canonical}, true
}

// relativeMediaRel 把真实路径折成库根相对路径，并用同一套安全规则复核真实位置，
// 防止库内符号链接别名指向被拒绝目录。
func relativeMediaRel(realRoot, real string) (string, bool) {
	rel, err := filepath.Rel(realRoot, real)
	if err != nil {
		return "", false
	}
	rel = filepath.ToSlash(rel)
	if rel == "." || !validMediaRel(rel) {
		return "", false
	}
	return rel, true
}

// missingMediaRel 沿最近存在的祖先解析符号链接并拼回剩余段，得到不存在目标的规范相对路径；
// 已存在的别名指向被拒目录时整条拒绝，避免暂时不存在的路径被登记或以后被读。
func missingMediaRel(realRoot, rel string) (string, bool) {
	parts := strings.Split(rel, "/")
	for cut := len(parts); cut >= 1; cut-- {
		prefix := strings.Join(parts[:cut], "/")
		real, err := filepath.EvalSymlinks(filepath.Join(realRoot, filepath.FromSlash(prefix)))
		if err != nil {
			if !errors.Is(err, fs.ErrNotExist) {
				return "", false
			}
			if info, lerr := os.Lstat(filepath.Join(realRoot, filepath.FromSlash(prefix))); lerr == nil && info.Mode()&os.ModeSymlink != 0 {
				return "", false
			}
			continue
		}
		real, err = filepath.Abs(real)
		if err != nil || !insidePath(realRoot, real) {
			return "", false
		}
		baseRel, err := filepath.Rel(realRoot, real)
		if err != nil {
			return "", false
		}
		combined := filepath.ToSlash(baseRel)
		if combined == "." {
			combined = ""
		}
		if rest := strings.Join(parts[cut:], "/"); rest != "" {
			if combined == "" {
				combined = rest
			} else {
				combined += "/" + rest
			}
		}
		if combined == "" || !validMediaRel(combined) {
			return "", false
		}
		return combined, true
	}
	return rel, true
}

// openInRoot 通过库根句柄按规范相对路径打开文件：即使路径在解析后被换成库外符号链接，也不会读出去。
func openInRoot(root, rel string) (*os.File, error) {
	r, err := os.OpenRoot(root)
	if err != nil {
		return nil, err
	}
	defer r.Close()
	return r.Open(filepath.FromSlash(rel))
}

func insidePath(base, target string) bool {
	rel, err := filepath.Rel(base, target)
	if err != nil {
		return false
	}
	if rel == "." {
		return true
	}
	return rel != ".." &&
		!strings.HasPrefix(rel, ".."+string(filepath.Separator)) &&
		!filepath.IsAbs(rel)
}

// mediaRel 把 URL 路径收成库内相对路径：只接受规范、无空段/穿越的库内本地路径。
func mediaRel(urlPath string) (string, bool) {
	if urlPath == "" || urlPath[0] != '/' {
		return "", false
	}
	p := strings.ReplaceAll(urlPath, `\`, "/")
	rel := p[1:]
	if rel == "" {
		return "", false
	}
	for _, r := range rel {
		if r < 0x20 || r == 0x7f {
			return "", false
		}
	}
	if !validMediaRel(rel) {
		return "", false
	}
	return rel, true
}

func validMediaRel(rel string) bool {
	if rel == "" || strings.HasPrefix(rel, "/") || strings.Contains(rel, `\`) || strings.Contains(rel, ":") {
		return false
	}
	for _, r := range rel {
		if r < 0x20 || r == 0x7f {
			return false
		}
	}
	for _, segment := range strings.Split(rel, "/") {
		if segment == "" || segment == "." || segment == ".." {
			return false
		}
		// Windows 会吃掉段尾的点和空格：.git. 会落到 .git，直接拒绝避免绕过目录拒绝。
		// v1 仅支持 Windows/WebView2；各平台统一拒绝以保证测试宿主与运行宿主行为一致。
		if strings.HasSuffix(segment, ".") || strings.HasSuffix(segment, " ") {
			return false
		}
	}
	if !filepath.IsLocal(filepath.FromSlash(rel)) {
		return false
	}
	return !deniedMediaRel(rel)
}

// deniedMediaRel 拒绝应用内部状态目录与版本库元数据；其余库内图片路径按内容确认为准。
func deniedMediaRel(rel string) bool {
	lower := strings.ToLower(rel)
	segments := strings.Split(lower, "/")
	if len(segments) == 0 {
		return true
	}
	switch segments[0] {
	case strings.ToLower(library.LegacyJournalDir), strings.ToLower(library.LegacyStagedDir):
		return true
	case strings.ToLower(library.AppDir):
		if len(segments) > 1 {
			second := segments[1]
			if second == "journal" || second == "staged" {
				return true
			}
		}
	}
	for _, segment := range segments {
		switch segment {
		case ".git", ".svn", ".hg", ".bzr":
			return true
		}
	}
	return false
}

func isInternalMediaRel(rel string) bool {
	lower := strings.ToLower(rel)
	for _, dir := range []string{
		library.MediaDir,
		library.CoversDir,
		library.LegacyMediaDir,
		library.LegacyCoversDir,
	} {
		lowerDir := strings.ToLower(dir)
		if lower == lowerDir || strings.HasPrefix(lower, lowerDir+"/") {
			return true
		}
	}
	return false
}

func contentTypeOf(ext string) string {
	switch ext {
	case ".jpg":
		return "image/jpeg"
	case ".png":
		return "image/png"
	case ".gif":
		return "image/gif"
	case ".webp":
		return "image/webp"
	default:
		return "application/octet-stream"
	}
}

func etag(info os.FileInfo) string {
	return fmt.Sprintf(`"%x-%x"`, info.ModTime().UnixMilli(), info.Size())
}
