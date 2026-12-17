package media

import (
	"fmt"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"strings"

	"tangzhi/internal/library"
)

// Handler 只把新布局 .bonbon-notes/covers|media/ 与旧布局 covers|media/ 里的文件发给页面。
// root 每次请求现取：换库之后旧请求不能读到旧根。
func Handler(root func() string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			w.Header().Set("Allow", "GET, HEAD")
			http.Error(w, http.StatusText(http.StatusMethodNotAllowed), http.StatusMethodNotAllowed)
			return
		}
		rel, ok := mediaRel(r.URL.Path)
		if !ok {
			http.NotFound(w, r)
			return
		}
		base := root()
		if base == "" {
			http.NotFound(w, r)
			return
		}
		full := filepath.Join(base, filepath.FromSlash(rel))
		info, err := os.Stat(full)
		if err != nil || info.IsDir() {
			http.NotFound(w, r)
			return
		}
		f, err := os.Open(full)
		if err != nil {
			http.NotFound(w, r)
			return
		}
		defer f.Close()
		w.Header().Set("ETag", etag(info))
		// no-cache 让浏览器每次拿 ETag 来问：同一路径换了封面时能立刻看到新图。
		w.Header().Set("Cache-Control", "no-cache")
		http.ServeContent(w, r, info.Name(), info.ModTime(), f)
	})
}

// mediaRel 把 URL 路径收成库内相对路径；只认新旧封面/插图目录下的文件。
func mediaRel(urlPath string) (string, bool) {
	p := strings.ReplaceAll(urlPath, `\`, "/")
	p = path.Clean("/" + p)
	p = strings.TrimPrefix(p, "/")
	allowed := false
	for _, dir := range []string{library.CoversDir, library.MediaDir, library.LegacyCoversDir, library.LegacyMediaDir} {
		if rest, ok := strings.CutPrefix(p, dir+"/"); ok && rest != "" {
			allowed = true
			break
		}
	}
	if !allowed || !filepath.IsLocal(filepath.FromSlash(p)) {
		return "", false
	}
	return p, true
}

func etag(info os.FileInfo) string {
	return fmt.Sprintf(`"%x-%x"`, info.ModTime().UnixMilli(), info.Size())
}
