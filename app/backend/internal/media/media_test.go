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
	"os"
	"path/filepath"
	"regexp"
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
	if err := os.WriteFile(filepath.Join(root, "covers", "a.png"), []byte("cover bytes"), 0o666); err != nil {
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

func TestHandlerServesOnlyCoversAndMedia(t *testing.T) {
	root := newRoot(t)
	h := Handler(func() string { return root })

	rec := serve(t, h, "/covers/a.png")
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /covers/a.png = %d", rec.Code)
	}
	if rec.Body.String() != "cover bytes" {
		t.Errorf("body = %q", rec.Body.String())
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
	for path, body := range map[string]string{newCover: "new cover bytes", newMedia: "new media bytes"} {
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(body), 0o666); err != nil {
			t.Fatal(err)
		}
	}
	h := Handler(func() string { return root })
	for target, body := range map[string]string{
		"/.bonbon-notes/covers/new.png":     "new cover bytes",
		"/.bonbon-notes/media/2026/pic.png": "new media bytes",
	} {
		rec := serve(t, h, target)
		if rec.Code != http.StatusOK || rec.Body.String() != body {
			t.Errorf("GET %s = %d %q, want 200 %q", target, rec.Code, rec.Body.String(), body)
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
