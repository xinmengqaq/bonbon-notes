package media

import (
	"bytes"
	"encoding/base64"
	"errors"
	"hash/crc32"
	"image"
	"image/color"
	"image/gif"
	"image/jpeg"
	"image/png"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"testing"
	"time"

	"tangzhi/internal/library"
)

func pngBytes(t *testing.T, w, h int, alpha bool) []byte {
	t.Helper()
	img := image.NewNRGBA(image.Rect(0, 0, w, h))
	a := uint8(0xFF)
	if alpha {
		a = 0x80
	}
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			img.SetNRGBA(x, y, color.NRGBA{R: uint8(x), G: uint8(y), B: 0x40, A: a})
		}
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func jpegBytes(t *testing.T, w, h int) []byte {
	t.Helper()
	img := image.NewNRGBA(image.Rect(0, 0, w, h))
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			img.SetNRGBA(x, y, color.NRGBA{R: uint8(x), G: uint8(y), B: 0x60, A: 0xFF})
		}
	}
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, img, &jpeg.Options{Quality: 90}); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func gifBytes(t *testing.T, w, h int) []byte {
	t.Helper()
	pal := color.Palette{color.Black, color.White}
	frames := make([]*image.Paletted, 2)
	for i := range frames {
		p := image.NewPaletted(image.Rect(0, 0, w, h), pal)
		for y := 0; y < h; y++ {
			for x := 0; x < w; x++ {
				p.SetColorIndex(x, y, uint8((x+y+i)%2))
			}
		}
		frames[i] = p
	}
	var buf bytes.Buffer
	if err := gif.EncodeAll(&buf, &gif.GIF{Image: frames, Delay: []int{10, 10}}); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

// webp1x1 是 x/image/webp 能解的一张最小 WebP；Go 标准库没有 WebP 编码器，只能用现成字节。
var webp1x1 = mustBase64("UklGRiQAAABXRUJQVlA4IBgAAAAwAQCdASoBAAEAAwA0JaQAA3AA/vuUAAA=")

func mustBase64(s string) []byte {
	b, err := base64.StdEncoding.DecodeString(s)
	if err != nil {
		panic(err)
	}
	return b
}

// giantPNG 造一个只声明尺寸的 PNG：解码配置能读出 10000×10000，数据却只有几十字节。
func giantPNG(w, h uint32) []byte {
	var b bytes.Buffer
	b.Write([]byte("\x89PNG\r\n\x1a\n"))
	ihdr := make([]byte, 13)
	ihdr[0], ihdr[1], ihdr[2], ihdr[3] = byte(w>>24), byte(w>>16), byte(w>>8), byte(w)
	ihdr[4], ihdr[5], ihdr[6], ihdr[7] = byte(h>>24), byte(h>>16), byte(h>>8), byte(h)
	ihdr[8], ihdr[9] = 8, 6 // 8 位、RGBA
	writeChunk(&b, "IHDR", ihdr)
	writeChunk(&b, "IEND", nil)
	return b.Bytes()
}

func writeChunk(b *bytes.Buffer, kind string, data []byte) {
	var n [4]byte
	n[0], n[1], n[2], n[3] = byte(len(data)>>24), byte(len(data)>>16), byte(len(data)>>8), byte(len(data))
	b.Write(n[:])
	body := append([]byte(kind), data...)
	b.Write(body)
	var crc [4]byte
	sum := crc32.ChecksumIEEE(body)
	crc[0], crc[1], crc[2], crc[3] = byte(sum>>24), byte(sum>>16), byte(sum>>8), byte(sum)
	b.Write(crc[:])
}

func TestFormatRecognizesFourFormatsByHeader(t *testing.T) {
	for name, c := range map[string]struct {
		src []byte
		ext string
	}{
		"jpeg": {jpegBytes(t, 2, 2), ".jpg"},
		"png":  {pngBytes(t, 2, 2, false), ".png"},
		"gif":  {gifBytes(t, 2, 2), ".gif"},
		"webp": {webp1x1, ".webp"},
	} {
		ext, ok := Format(c.src)
		if !ok || ext != c.ext {
			t.Errorf("%s: Format() = %q, %v, want %q", name, ext, ok, c.ext)
		}
	}
	// 扩展名不可信：JPEG 的字节放在 .png 名下也还是 JPEG。
	if ext, ok := Format(jpegBytes(t, 2, 2)); !ok || ext != ".jpg" {
		t.Errorf("Format(jpeg) = %q, %v", ext, ok)
	}
}

func TestFormatRejectsUnknownHeaders(t *testing.T) {
	for name, src := range map[string][]byte{
		"empty":   nil,
		"text":    []byte("hello, this is not an image"),
		"riff":    []byte("RIFF0000WAVE"),
		"png-ish": []byte("\x89PNG\r\n\x1a"),
	} {
		if ext, ok := Format(src); ok {
			t.Errorf("%s: Format() = %q, true, want unsupported", name, ext)
		}
	}
}

func TestPrepareRejectsUnsupportedAndBrokenBytes(t *testing.T) {
	at := time.Date(2026, 12, 13, 0, 0, 0, 0, time.UTC)
	if _, err := Prepare(Inline, "id", []byte("not an image"), at); !errors.Is(err, ErrUnsupported) {
		t.Errorf("Prepare(text) = %v, want ErrUnsupported", err)
	}
	broken := append([]byte("\x89PNG\r\n\x1a\n"), []byte("garbage")...)
	if _, err := Prepare(Inline, "id", broken, at); !errors.Is(err, ErrDecode) {
		t.Errorf("Prepare(broken png) = %v, want ErrDecode", err)
	}
}

func TestPrepareAcceptsFilesLargerThanTheOldByteLimit(t *testing.T) {
	at := time.Date(2026, 12, 13, 0, 0, 0, 0, time.UTC)
	// 小图后面垫 21 MiB：单机应用不按原始字节拒绝，能解码就收。
	src := append(pngBytes(t, 4, 4, false), make([]byte, 21<<20)...)
	if f, err := Prepare(Inline, "id", src, at); err != nil || len(f.Data) == 0 {
		t.Errorf("Prepare(21 MiB png) = %d bytes, %v", len(f.Data), err)
	}
}

func TestPrepareDoesNotGateOnDeclaredPixelCount(t *testing.T) {
	at := time.Date(2026, 12, 13, 0, 0, 0, 0, time.UTC)
	// 只声明 1 亿像素、没有图像数据：应该进解码器后报 ErrDecode，而不是按像素数提前拒绝。
	if _, err := Prepare(Inline, "id", giantPNG(10_000, 10_000), at); !errors.Is(err, ErrDecode) {
		t.Errorf("Prepare(giant png) = %v, want ErrDecode", err)
	}
}

func TestPrepareKeepsTransparencyAsPNGAndOpaqueAsJPEG(t *testing.T) {
	at := time.Date(2026, 12, 13, 0, 0, 0, 0, time.UTC)
	inline, err := Prepare(Inline, "id", pngBytes(t, 4, 4, true), at)
	if err != nil {
		t.Fatal(err)
	}
	if ext, _ := Format(inline.Data); ext != ".png" {
		t.Errorf("transparent png became %q, want .png", ext)
	}
	if !strings.HasSuffix(inline.Rel, ".png") {
		t.Errorf("rel = %q, want a .png name", inline.Rel)
	}

	opaque, err := Prepare(Inline, "id", pngBytes(t, 4, 4, false), at)
	if err != nil {
		t.Fatal(err)
	}
	if ext, _ := Format(opaque.Data); ext != ".jpg" {
		t.Errorf("opaque png became %q, want .jpg", ext)
	}
	if !strings.HasSuffix(opaque.Rel, ".jpg") {
		t.Errorf("rel = %q, want a .jpg name", opaque.Rel)
	}
}

func TestPrepareScalesLongestEdge(t *testing.T) {
	at := time.Date(2026, 12, 13, 0, 0, 0, 0, time.UTC)
	src := pngBytes(t, 2000, 1000, false)

	inline, err := Prepare(Inline, "id", src, at)
	if err != nil {
		t.Fatal(err)
	}
	cfg, _, err := image.DecodeConfig(bytes.NewReader(inline.Data))
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Width != 1600 || cfg.Height != 800 {
		t.Errorf("inline size = %dx%d, want 1600x800", cfg.Width, cfg.Height)
	}

	cover, err := Prepare(Cover, "id", src, at)
	if err != nil {
		t.Fatal(err)
	}
	cfg, _, err = image.DecodeConfig(bytes.NewReader(cover.Data))
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Width != 1024 || cfg.Height != 512 {
		t.Errorf("cover size = %dx%d, want 1024x512", cfg.Width, cfg.Height)
	}
}

func TestPrepareLeavesGIFAlone(t *testing.T) {
	at := time.Date(2026, 12, 13, 0, 0, 0, 0, time.UTC)
	src := gifBytes(t, 2000, 1000)
	f, err := Prepare(Inline, "id", src, at)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(f.Data, src) {
		t.Error("the GIF bytes were changed; the animation would be lost")
	}
	if !strings.HasSuffix(f.Rel, ".gif") {
		t.Errorf("rel = %q, want .gif", f.Rel)
	}
}

func TestPrepareDecodesWebP(t *testing.T) {
	at := time.Date(2026, 12, 13, 0, 0, 0, 0, time.UTC)
	f, err := Prepare(Cover, "id", webp1x1, at)
	if err != nil {
		t.Fatalf("Prepare(webp) = %v", err)
	}
	if ext, ok := Format(f.Data); !ok || (ext != ".jpg" && ext != ".png") {
		t.Errorf("re-encoded webp = %q, %v", ext, ok)
	}
	if len(f.Data) == 0 {
		t.Error("empty image data")
	}
}

func TestPrepareNamesCoversAndInlineImages(t *testing.T) {
	at := time.Date(2025, 3, 4, 0, 0, 0, 0, time.UTC)
	src := pngBytes(t, 2, 2, true)

	cover, err := Prepare(Cover, "7f3a2c", src, at)
	if err != nil {
		t.Fatal(err)
	}
	if !regexp.MustCompile(`^\.bonbon-notes/covers/7f3a2c-[a-z2-7]{8}\.png$`).MatchString(cover.Rel) {
		t.Errorf("cover rel = %q, want covers/7f3a2c-<8 base32>.png", cover.Rel)
	}

	inline, err := Prepare(Inline, "7f3a2c", src, at)
	if err != nil {
		t.Fatal(err)
	}
	pattern := regexp.MustCompile(`^\.bonbon-notes/media/2025/[a-z2-7]{12}\.png$`)
	if !pattern.MatchString(inline.Rel) {
		t.Errorf("inline rel = %q, want media/<year>/<12 base32>.png", inline.Rel)
	}
	if !filepath.IsLocal(filepath.FromSlash(inline.Rel)) {
		t.Errorf("inline rel %q is not inside the root", inline.Rel)
	}
}

func TestCoverNameSanitizesUnsafeIDs(t *testing.T) {
	for _, id := range []string{"7f3a2c", "abc-DEF_09", strings.Repeat("a", 40)} {
		if got := CoverName(id); got != id {
			t.Errorf("CoverName(%q) = %q, want it unchanged", id, got)
		}
	}
	for _, id := range []string{"", "../x", `a\b`, strings.Repeat("a", 41), "中文", "a/b"} {
		got := CoverName(id)
		if len(got) != 16 || !strings.HasPrefix(got, "h") {
			t.Errorf("CoverName(%q) = %q, want h + 15 hex chars", id, got)
		}
		rel := library.CoversDir + "/" + got + ".png"
		if !filepath.IsLocal(filepath.FromSlash(rel)) {
			t.Errorf("CoverName(%q) produced %q, which escapes covers/", id, rel)
		}
		if !OwnsCover(id, rel) {
			t.Errorf("OwnsCover(%q, %q) = false", id, rel)
		}
	}
	// 同一 id 每次一样：换封面要能算出旧路径。
	if CoverName("../x") != CoverName("../x") {
		t.Error("CoverName is not stable")
	}
}

func TestOwnsCoverOnlyMatchesItsOwnFiles(t *testing.T) {
	id := "7f3a2c"
	for _, c := range []struct {
		rel  string
		want bool
	}{
		{"covers/7f3a2c.jpg", true},
		{"covers/7f3a2c.webp", true},
		{`covers\7f3a2c.png`, true},
		{"covers/7f3a2c", true},
		{"media/2026/7f3a2c.jpg", false},
		{"covers/other.jpg", false},
		{"covers/7f3a2c.tar.gz", false},
		{"covers", false},
		{"notes/7f3a2c.md", false},
		{"", false},
	} {
		if got := OwnsCover(id, c.rel); got != c.want {
			t.Errorf("OwnsCover(%q, %q) = %v, want %v", id, c.rel, got, c.want)
		}
	}
}

func TestCoverFromBytesCopiesWithoutReEncoding(t *testing.T) {
	src := gifBytes(t, 3, 3)
	f, ok := CoverFromBytes("9x", src)
	if !ok {
		t.Fatal("CoverFromBytes(gif) = false")
	}
	if !regexp.MustCompile(`^\.bonbon-notes/covers/9x-[a-z2-7]{8}\.gif$`).MatchString(f.Rel) {
		t.Errorf("rel = %q, want covers/9x-<8 base32>.gif", f.Rel)
	}
	if !bytes.Equal(f.Data, src) {
		t.Error("the bytes were changed")
	}
	again, ok := CoverFromBytes("9x", src)
	if !ok || again.Rel == f.Rel {
		t.Error("the random segment did not change between writes")
	}

	if _, ok := CoverFromBytes("9x", []byte("not an image")); ok {
		t.Error("CoverFromBytes(text) = true")
	}
	big := append(pngBytes(t, 3, 3, false), make([]byte, 21<<20)...)
	if f, ok := CoverFromBytes("9x", big); !ok || len(f.Data) != len(big) {
		t.Error("CoverFromBytes(large png) did not copy it")
	}
}

func TestWriteCreatesDirectoriesAndWritesTheBytes(t *testing.T) {
	root := t.TempDir()
	f := File{Rel: library.MediaDir + "/2026/abc.png", Data: []byte("png bytes")}
	if err := Write(root, f); err != nil {
		t.Fatal(err)
	}
	got, err := os.ReadFile(filepath.Join(root, filepath.FromSlash(library.MediaDir), "2026", "abc.png"))
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, f.Data) {
		t.Errorf("on disk = %q", got)
	}
}

func newRoot(t *testing.T) string {
	t.Helper()
	root := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, "covers"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "covers", "a.png"), pngBytes(t, 2, 2, false), 0o666); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(root, "notes"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "notes", "x.md"), []byte("# secret"), 0o666); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(root, "covers", "sub"), 0o755); err != nil {
		t.Fatal(err)
	}
	return root
}

func serve(t *testing.T, h http.Handler, target string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(http.MethodGet, target, nil)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func TestHandlerServesOnlySafeLibraryImagesAndRejectsNonImages(t *testing.T) {
	root := newRoot(t)
	h := Handler(func() string { return root })

	rec := serve(t, h, "/covers/a.png")
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /covers/a.png = %d", rec.Code)
	}
	wantCover, err := os.ReadFile(filepath.Join(root, "covers", "a.png"))
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(rec.Body.Bytes(), wantCover) {
		t.Errorf("body = %q, want the cover bytes", rec.Body.String())
	}
	if rec.Header().Get("X-Content-Type-Options") != "nosniff" {
		t.Errorf("X-Content-Type-Options = %q, want nosniff", rec.Header().Get("X-Content-Type-Options"))
	}
	if ct := rec.Header().Get("Content-Type"); ct != "image/png" {
		t.Errorf("content type = %q", ct)
	}
	if rec.Header().Get("ETag") == "" {
		t.Error("no ETag")
	}

	for _, target := range []string{
		"/notes/x.md",
		"/covers/../notes/x.md",
		"/covers/%2e%2e/notes/x.md",
		"/../notes/x.md",
		"/covers",
		"/media",
		"/covers/sub",
		"/covers/missing.png",
		"/",
	} {
		if rec := serve(t, h, target); rec.Code != http.StatusNotFound {
			t.Errorf("GET %s = %d, want 404", target, rec.Code)
		}
	}
}

func TestHandlerServesNewLayoutPathsAndRejectsEscape(t *testing.T) {
	root := newRoot(t)
	newCover := filepath.Join(root, filepath.FromSlash(library.CoversDir), "new.png")
	newMedia := filepath.Join(root, filepath.FromSlash(library.MediaDir), "2026", "pic.png")
	coverBytes := pngBytes(t, 3, 2, true)
	mediaBytes := pngBytes(t, 2, 3, false)
	for path, body := range map[string][]byte{newCover: coverBytes, newMedia: mediaBytes} {
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, body, 0o666); err != nil {
			t.Fatal(err)
		}
	}
	h := Handler(func() string { return root })
	for target, body := range map[string][]byte{
		"/.bonbon-notes/covers/new.png":     coverBytes,
		"/.bonbon-notes/media/2026/pic.png": mediaBytes,
	} {
		rec := serve(t, h, target)
		if rec.Code != http.StatusOK || !bytes.Equal(rec.Body.Bytes(), body) {
			t.Errorf("GET %s = %d %q, want 200 image bytes", target, rec.Code, rec.Body.String())
		}
	}
	for _, target := range []string{
		"/.bonbon-notes/covers/../notes/x.md",
		"/.bonbon-notes/%2e%2e/notes/x.md",
		"/.bonbon-notes/covers",
		"/.bonbon-notes/media/",
		"/.bonbon-notes/other/a.png",
		"/.bonbon-notes/covers/missing.png",
	} {
		if rec := serve(t, h, target); rec.Code != http.StatusNotFound {
			t.Errorf("GET %s = %d, want 404", target, rec.Code)
		}
	}
}

func TestHandlerAnswers304WithTheETag(t *testing.T) {
	root := newRoot(t)
	h := Handler(func() string { return root })

	first := serve(t, h, "/covers/a.png")
	etag := first.Header().Get("ETag")
	if etag == "" {
		t.Fatal("no ETag")
	}
	req := httptest.NewRequest(http.MethodGet, "/covers/a.png", nil)
	req.Header.Set("If-None-Match", etag)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusNotModified {
		t.Errorf("conditional GET = %d, want 304", rec.Code)
	}
	if rec.Body.Len() != 0 {
		t.Errorf("304 carried %d body bytes", rec.Body.Len())
	}
}

func TestHandlerWithoutRootIsNotFound(t *testing.T) {
	h := Handler(func() string { return "" })
	if rec := serve(t, h, "/covers/a.png"); rec.Code != http.StatusNotFound {
		t.Errorf("GET without root = %d, want 404", rec.Code)
	}
}

func TestHandlerRejectsOtherMethods(t *testing.T) {
	h := Handler(func() string { return newRoot(t) })
	req := httptest.NewRequest(http.MethodPost, "/covers/a.png", nil)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusMethodNotAllowed {
		t.Errorf("POST = %d, want 405", rec.Code)
	}
}

func escapedPath(rel string) string {
	parts := strings.Split(rel, "/")
	for i, part := range parts {
		parts[i] = url.PathEscape(part)
	}
	return "/" + strings.Join(parts, "/")
}

func writeImage(t *testing.T, root, rel string, data []byte) string {
	t.Helper()
	full := filepath.Join(root, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(full, data, 0o666); err != nil {
		t.Fatal(err)
	}
	return full
}

// symlinkOrLog 在主机不允许创建符号链接时只跳过依赖链接的子用例，非链接安全断言仍照常执行。
func symlinkOrLog(t *testing.T, target, link string) bool {
	t.Helper()
	if err := os.Symlink(target, link); err != nil {
		t.Logf("symlink %s unavailable; skipping symlink subcase: %v", link, err)
		return false
	}
	return true
}

func TestHandlerServesAnySafeLibraryImageByContent(t *testing.T) {
	root := t.TempDir()
	img := pngBytes(t, 3, 2, true)
	writeImage(t, root, "笔记/assets/冯·诺依曼体系结构.png", img)
	writeImage(t, root, "笔记/note.md", []byte("# secret"))
	writeImage(t, root, "assets/fake.png", []byte("not an image"))
	h := Handler(func() string { return root })

	rec := serve(t, h, escapedPath("笔记/assets/冯·诺依曼体系结构.png"))
	if rec.Code != http.StatusOK || !bytes.Equal(rec.Body.Bytes(), img) {
		t.Fatalf("GET library image = %d %q, want 200 png bytes", rec.Code, rec.Body.String())
	}
	if got := rec.Header().Get("Content-Type"); got != "image/png" {
		t.Errorf("Content-Type = %q, want image/png", got)
	}
	if got := rec.Header().Get("X-Content-Type-Options"); got != "nosniff" {
		t.Errorf("X-Content-Type-Options = %q, want nosniff", got)
	}
	if rec.Header().Get("ETag") == "" || rec.Header().Get("Cache-Control") != "no-cache" {
		t.Errorf("headers = %v, want ETag and Cache-Control: no-cache", rec.Header())
	}

	for _, rel := range []string{"笔记/note.md", "assets/fake.png", "笔记/assets/missing.png"} {
		if r := serve(t, h, escapedPath(rel)); r.Code != http.StatusNotFound {
			t.Errorf("GET %s = %d, want 404", rel, r.Code)
		}
	}

	// Range 与条件请求仍由同一实现处理。
	rangeReq := httptest.NewRequest(http.MethodGet, escapedPath("笔记/assets/冯·诺依曼体系结构.png"), nil)
	rangeReq.Header.Set("Range", "bytes=0-3")
	rangeRec := httptest.NewRecorder()
	h.ServeHTTP(rangeRec, rangeReq)
	if rangeRec.Code != http.StatusPartialContent || !bytes.Equal(rangeRec.Body.Bytes(), img[:4]) {
		t.Errorf("range GET = %d %q, want 206 first four bytes", rangeRec.Code, rangeRec.Body.String())
	}
}

func TestHandlerRejectsStateDirectoriesAndEscapes(t *testing.T) {
	root := t.TempDir()
	img := pngBytes(t, 2, 2, false)
	writeImage(t, root, "ok.png", img)
	denied := []string{
		".bonbon-notes/journal/ledger.png",
		".bonbon-notes/staged/stage.png",
		".journal/old.png",
		".staged/old.png",
		".git/objects/pack.png",
		"notes/.git/x.png",
	}
	for _, rel := range denied {
		writeImage(t, root, rel, img)
	}
	h := Handler(func() string { return root })
	for _, rel := range denied {
		if r := serve(t, h, escapedPath(rel)); r.Code != http.StatusNotFound {
			t.Errorf("GET %s = %d, want 404", rel, r.Code)
		}
	}
	if r := serve(t, h, "/.bonbon-notes/staged"); r.Code != http.StatusNotFound {
		t.Errorf("GET staged dir = %d, want 404", r.Code)
	}
	if state, ok := Inspect(root, ".bonbon-notes/journal/ledger.png"); ok || state.Exists {
		t.Errorf("Inspect(journal) = %+v, %v; want rejected", state, ok)
	}
	if state, ok := Inspect(root, "ok.png"); !ok || !state.Exists {
		t.Errorf("Inspect(ok.png) = %+v, %v; want existing", state, ok)
	}
	for _, target := range []string{
		"/.git./objects/pack.png",
		"/.bonbon-notes/staged./stage.png",
		"/.bonbon-notes/journal./ledger.png",
		"/.git%20/objects/pack.png",
	} {
		if r := serve(t, h, target); r.Code != http.StatusNotFound {
			t.Errorf("GET trailing-dot/space alias %s = %d, want 404", target, r.Code)
		}
	}

	for _, target := range []string{
		"/../ok.png",
		"/%2e%2e/ok.png",
		"/notes/%2e%2e/ok.png",
		"/%2fok.png",
		"//ok.png",
		"/notes//ok.png",
		"/notes/./ok.png",
		"/notes/..",
		"/",
	} {
		if r := serve(t, h, target); r.Code != http.StatusNotFound {
			t.Errorf("GET %s = %d, want 404", target, r.Code)
		}
	}

	// 符号链接指向库外：安全校验解析真实路径后拒绝；库内的链接仍按内容放行。
	outside := t.TempDir()
	secret := writeImage(t, outside, "secret.png", img)
	if symlinkOrLog(t, outside, filepath.Join(root, "outside-link")) {
		if r := serve(t, h, "/outside-link/secret.png"); r.Code != http.StatusNotFound {
			t.Errorf("GET escaping directory symlink = %d, want 404", r.Code)
		}
	}
	if symlinkOrLog(t, secret, filepath.Join(root, "escape.png")) {
		if r := serve(t, h, "/escape.png"); r.Code != http.StatusNotFound {
			t.Errorf("GET escaping file symlink = %d, want 404", r.Code)
		}
	}
	inside := writeImage(t, root, "inside.png", img)
	if symlinkOrLog(t, inside, filepath.Join(root, "link-inside.png")) {
		if r := serve(t, h, "/link-inside.png"); r.Code != http.StatusOK {
			t.Errorf("GET inside symlink = %d, want 200", r.Code)
		}
	}

	// 库内符号链接别名指向被拒目录时，解析后的真实相对路径仍需被拒绝。
	if symlinkOrLog(t, filepath.Join(root, ".git"), filepath.Join(root, "alias-git")) {
		if r := serve(t, h, "/alias-git/objects/pack.png"); r.Code != http.StatusNotFound {
			t.Errorf("GET git alias = %d, want 404", r.Code)
		}
	}
	if symlinkOrLog(t, filepath.Join(root, ".bonbon-notes", "staged"), filepath.Join(root, "alias-staged")) {
		for _, target := range []string{"/alias-staged/stage.png", "/alias-staged/missing.png"} {
			if r := serve(t, h, target); r.Code != http.StatusNotFound {
				t.Errorf("GET staged alias %s = %d, want 404", target, r.Code)
			}
		}
	}
	if symlinkOrLog(
		t,
		filepath.Join(root, ".bonbon-notes", "staged", "stage.png"),
		filepath.Join(root, "alias-cover.png"),
	) {
		if r := serve(t, h, "/alias-cover.png"); r.Code != http.StatusNotFound {
			t.Errorf("GET staged file alias = %d, want 404", r.Code)
		}
	}
}

func TestHandlerWithObservesRequestPathsAndCanonicalSafety(t *testing.T) {
	root := t.TempDir()
	img := pngBytes(t, 2, 2, false)
	writeImage(t, root, ".git/secret.png", img)
	writeImage(t, root, ".bonbon-notes/staged/stage.png", img)
	writeImage(t, root, filepath.Join(library.MediaDir, "2026", "a.png"), img)
	writeImage(t, root, "assets/ok.png", img)
	type obs struct {
		rel    string
		exists bool
	}
	var seen []obs
	h := HandlerWith(
		func() (string, uint64) { return root, 1 },
		func(_ string, _ uint64, rel string, exists bool, _, _ int64) {
			seen = append(seen, obs{rel, exists})
		},
	)

	// 不依赖符号链接的核心安全断言始终执行；请求路径保持调用方传入的相对路径。
	for _, target := range []string{
		"/.git./secret.png",
		"/.bonbon-notes/staged./stage.png",
		"/media/2026/missing.png",
		"/.bonbon-notes/media/2026/missing.png",
	} {
		if r := serve(t, h, target); r.Code != http.StatusNotFound {
			t.Errorf("GET rejected/internal %s = %d, want 404", target, r.Code)
		}
	}
	if len(seen) != 0 {
		t.Fatalf("observed rejected/internal paths: %+v", seen)
	}
	if r := serve(t, h, "/assets/ok.png"); r.Code != http.StatusOK {
		t.Fatalf("GET external = %d, want 200", r.Code)
	}
	if r := serve(t, h, "/assets/missing.png"); r.Code != http.StatusNotFound {
		t.Fatalf("GET missing external = %d, want 404", r.Code)
	}
	want := []obs{{"assets/ok.png", true}, {"assets/missing.png", false}}
	if len(seen) != len(want) || seen[0] != want[0] || seen[1] != want[1] {
		t.Fatalf("observed = %+v, want %+v", seen, want)
	}

	// 别名请求的观察路径保留别名原路径；规范路径仍复核拒绝目录、内部媒体与库根。
	if !symlinkOrLog(t, filepath.Join(root, ".git"), filepath.Join(root, "alias-git")) ||
		!symlinkOrLog(t, filepath.Join(root, ".bonbon-notes", "staged"), filepath.Join(root, "alias-staged")) ||
		!symlinkOrLog(t, filepath.Join(root, filepath.FromSlash(library.MediaDir)), filepath.Join(root, "alias-media")) ||
		!symlinkOrLog(t, filepath.Join(root, "assets"), filepath.Join(root, "alias-assets")) {
		return
	}
	for _, target := range []string{
		"/alias-git/secret.png",
		"/alias-staged/stage.png",
		"/alias-staged/missing.png",
		"/alias-media/2026/missing.png",
	} {
		if r := serve(t, h, target); r.Code != http.StatusNotFound {
			t.Errorf("GET rejected alias %s = %d, want 404", target, r.Code)
		}
	}
	if len(seen) != 2 {
		t.Fatalf("observed rejected/internal alias paths: %+v", seen)
	}
	if r := serve(t, h, "/alias-media/2026/a.png"); r.Code != http.StatusOK {
		t.Fatalf("GET internal alias = %d, want 200", r.Code)
	}
	if len(seen) != 2 {
		t.Fatalf("observed internal alias path: %+v", seen)
	}
	if r := serve(t, h, "/alias-assets/ok.png"); r.Code != http.StatusOK {
		t.Fatalf("GET alias external = %d, want 200", r.Code)
	}
	if r := serve(t, h, "/alias-assets/missing.png"); r.Code != http.StatusNotFound {
		t.Fatalf("GET missing through alias = %d, want 404", r.Code)
	}
	if r := serve(t, h, "/alias-assets/later.png"); r.Code != http.StatusNotFound {
		t.Fatalf("GET later missing through alias = %d, want 404", r.Code)
	}
	want = append(want,
		obs{"alias-assets/ok.png", true},
		obs{"alias-assets/missing.png", false},
		obs{"alias-assets/later.png", false},
	)
	if len(seen) != len(want) || seen[2] != want[2] || seen[3] != want[3] || seen[4] != want[4] {
		t.Fatalf("observed aliases = %+v, want %+v", seen, want)
	}
	writeImage(t, root, "assets/later.png", img)
	state, ok := Inspect(root, "alias-assets/later.png")
	if !ok || !state.Exists {
		t.Errorf("Inspect later alias = %+v, %v; want existing", state, ok)
	}
}

func TestHandlerObservesWindowsCaseRequestPath(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("case-insensitive request path behavior is Windows-only")
	}
	root := t.TempDir()
	img := pngBytes(t, 2, 2, false)
	writeImage(t, root, "assets/图.png", img)
	type obs struct {
		rel    string
		exists bool
	}
	var seen []obs
	h := HandlerWith(
		func() (string, uint64) { return root, 1 },
		func(_ string, _ uint64, rel string, exists bool, _, _ int64) {
			seen = append(seen, obs{rel, exists})
		},
	)
	if r := serve(t, h, escapedPath("ASSETS/图.png")); r.Code != http.StatusOK {
		t.Fatalf("GET mixed-case path = %d, want 200", r.Code)
	}
	if len(seen) != 1 || seen[0] != (obs{"ASSETS/图.png", true}) {
		t.Fatalf("observed mixed-case path = %+v, want request spelling", seen)
	}
	if r := serve(t, h, escapedPath("ASSETS/missing.png")); r.Code != http.StatusNotFound {
		t.Fatalf("GET mixed-case missing = %d, want 404", r.Code)
	}
	if len(seen) != 2 || seen[1] != (obs{"ASSETS/missing.png", false}) {
		t.Fatalf("observed mixed-case missing = %+v, want request spelling", seen)
	}
	writeImage(t, root, "assets/missing.png", img)
	state, ok := Inspect(root, "ASSETS/missing.png")
	if !ok || !state.Exists {
		t.Errorf("Inspect mixed-case appeared = %+v, %v; want existing", state, ok)
	}
}

func TestHandlerWithObservesExternalPathsAndRejectsStaleRoot(t *testing.T) {
	rootA, rootB := t.TempDir(), t.TempDir()
	imgA := pngBytes(t, 2, 2, false)
	imgB := pngBytes(t, 3, 3, true)
	if err := os.WriteFile(filepath.Join(rootA, "a.png"), imgA, 0o666); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(rootB, "a.png"), imgB, 0o666); err != nil {
		t.Fatal(err)
	}
	var root, gen = rootA, uint64(1)
	type obs struct {
		root   string
		gen    uint64
		rel    string
		exists bool
	}
	var seen []obs
	h := HandlerWith(
		func() (string, uint64) { return root, gen },
		func(r string, g uint64, rel string, exists bool, mtime, size int64) {
			seen = append(seen, obs{r, g, rel, exists})
		},
	)
	if rec := serve(t, h, "/a.png"); rec.Code != http.StatusOK || !bytes.Equal(rec.Body.Bytes(), imgA) {
		t.Fatalf("GET A /a.png = %d", rec.Code)
	}
	if len(seen) != 1 || seen[0] != (obs{rootA, 1, "a.png", true}) {
		t.Fatalf("observed = %+v, want root A gen 1 exists", seen)
	}
	if rec := serve(t, h, "/missing.png"); rec.Code != http.StatusNotFound {
		t.Fatalf("GET missing = %d, want 404", rec.Code)
	}
	if len(seen) != 2 || seen[1] != (obs{rootA, 1, "missing.png", false}) {
		t.Fatalf("observed missing = %+v", seen[1])
	}
	// 内部媒体目录不登记为外部候选。
	if rec := serve(t, h, "/media/2026/a.png"); rec.Code != http.StatusNotFound {
		t.Fatalf("GET internal missing = %d", rec.Code)
	}
	if len(seen) != 2 {
		t.Fatalf("observed internal path: %+v", seen)
	}

	root, gen = rootB, 2
	if rec := serve(t, h, "/a.png"); rec.Code != http.StatusOK || !bytes.Equal(rec.Body.Bytes(), imgB) {
		t.Fatalf("GET B /a.png = %d", rec.Code)
	}
	if len(seen) != 3 || seen[2] != (obs{rootB, 2, "a.png", true}) {
		t.Fatalf("observed after switch = %+v", seen)
	}

	// 回调返回的根在请求中途变了：旧根不能被读取/返回。
	calls := 0
	stale := HandlerWith(func() (string, uint64) {
		calls++
		if calls == 1 {
			return rootA, 1
		}
		return rootB, 2
	}, nil)
	if rec := serve(t, stale, "/a.png"); rec.Code != http.StatusNotFound {
		t.Errorf("GET with root changing mid-request = %d, want 404", rec.Code)
	}
}
