// Package media 管图片字节：格式识别、解码、缩放、命名、落盘。它不知道谁引用了图片。
package media

import (
	"bytes"
	"crypto/rand"
	"errors"
	"image"
	imagedraw "image/draw"
	_ "image/gif" // 只用于给 GIF 读声明尺寸，字节本身原样落盘
	"image/jpeg"
	"image/png"
	"math"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"

	xdraw "golang.org/x/image/draw"
	_ "golang.org/x/image/webp" // 让 image.Decode 认 WebP

	"tangzhi/internal/atomic"
	"tangzhi/internal/library"
)

const (
	CoverMaxEdge  = 1024
	InlineMaxEdge = 1600
)

var (
	ErrUnsupported = errors.New("media: the bytes are not a supported image")
	ErrDecode      = errors.New("media: the image cannot be decoded")
)

// Kind 决定缩放上限与命名位置：封面进 .bonbon-notes/covers/，插图进 .bonbon-notes/media/<年>/。
type Kind int

const (
	Cover Kind = iota
	Inline
)

// File 是一张准备好落盘的图片；Rel 是相对库根的斜杠路径。
type File struct {
	Rel  string
	Data []byte
}

const jpegQuality = 88

// limits 只让单测换小长边：造一张超过 1600 像素的真图太慢。
type limits struct {
	coverEdge  int
	inlineEdge int
}

var defaultLimits = limits{CoverMaxEdge, InlineMaxEdge}

// Prepare 把浏览器给的原始字节变成一张能直接落盘的图片：按文件头认格式、按 kind 缩放、重新命名。
func Prepare(kind Kind, src []byte, at time.Time) (File, error) {
	return prepare(kind, src, at, defaultLimits)
}

func prepare(kind Kind, src []byte, at time.Time, lim limits) (File, error) {
	ext, ok := Format(src)
	if !ok {
		return File{}, ErrUnsupported
	}
	// 只校验文件头和声明尺寸；不放大小上限，解码内存由机器自己兜。
	cfg, _, err := image.DecodeConfig(bytes.NewReader(src))
	if err != nil || cfg.Width <= 0 || cfg.Height <= 0 {
		return File{}, ErrDecode
	}
	// GIF 原样落盘：解码再编码会丢掉动画。
	if ext == ".gif" {
		return File{Rel: relFor(kind, ext, at), Data: slices.Clone(src)}, nil
	}
	img, _, err := image.Decode(bytes.NewReader(src))
	if err != nil {
		return File{}, ErrDecode
	}
	maxEdge := lim.coverEdge
	if kind == Inline {
		maxEdge = lim.inlineEdge
	}
	out := flatten(img, maxEdge)
	if hasAlpha(out) {
		var buf bytes.Buffer
		if err := png.Encode(&buf, out); err != nil {
			return File{}, err
		}
		return File{Rel: relFor(kind, ".png", at), Data: buf.Bytes()}, nil
	}
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, out, &jpeg.Options{Quality: jpegQuality}); err != nil {
		return File{}, err
	}
	return File{Rel: relFor(kind, ".jpg", at), Data: buf.Bytes()}, nil
}

// Format 只按文件头认格式，不信扩展名；认不出就是 ok=false。
func Format(src []byte) (ext string, ok bool) {
	switch {
	case len(src) >= 3 && src[0] == 0xFF && src[1] == 0xD8 && src[2] == 0xFF:
		return ".jpg", true
	case bytes.HasPrefix(src, []byte("\x89PNG\r\n\x1a\n")):
		return ".png", true
	case bytes.HasPrefix(src, []byte("GIF87a")), bytes.HasPrefix(src, []byte("GIF89a")):
		return ".gif", true
	case len(src) >= 12 && string(src[:4]) == "RIFF" && string(src[8:12]) == "WEBP":
		return ".webp", true
	}
	return "", false
}

// randomStem 每次写图都换随机名：页面里的图片地址跟着变，同扩展名换图也不会被浏览器旧缓存顶掉；
// 也带来身份无关的独立封面名。
func randomStem() string {
	return strings.ToLower(rand.Text()[:12])
}

// OwnsCover 判断 rel 是否位于应用封面目录 .bonbon-notes/covers/ 下。
// 旧根 covers/ 只读不回收：无法确认归属的文件不自动删除。
func OwnsCover(rel string) bool {
	rel = strings.ReplaceAll(rel, `\`, "/")
	return path.Dir(rel) == library.CoversDir
}

// IsLegacyCover 判断 rel 是否位于旧布局 covers/ 下。
// 旧根封面只读、显示或复制成新随机名；无法确认归属，不参与自动回收。
func IsLegacyCover(rel string) bool {
	rel = strings.ReplaceAll(rel, `\`, "/")
	return path.Dir(rel) == library.LegacyCoversDir
}

// CoverFromBytes 给复制笔记用：只认格式，原样复制字节，不缩放，生成独立随机名。
func CoverFromBytes(src []byte) (File, bool) {
	ext, ok := Format(src)
	if !ok {
		return File{}, false
	}
	return File{Rel: library.CoversDir + "/" + randomStem() + ext, Data: slices.Clone(src)}, true
}

// Reroll 给同一张已准备好的封面换一个新的落盘名；只在新建/改名撞上外部同名文件重试时用。
func Reroll(kind Kind, f File) File {
	if kind != Cover {
		return File{Rel: f.Rel, Data: slices.Clone(f.Data)}
	}
	return File{Rel: library.CoversDir + "/" + randomStem() + path.Ext(f.Rel), Data: slices.Clone(f.Data)}
}

// Write 建好目录再原子落盘；插图不经过事务，所以这里自己建年份目录。
func Write(root string, f File) error {
	full := filepath.Join(root, filepath.FromSlash(f.Rel))
	if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
		return err
	}
	return atomic.Write(full, f.Data)
}

func relFor(kind Kind, ext string, at time.Time) string {
	if kind == Cover {
		return library.CoversDir + "/" + randomStem() + ext
	}
	return library.MediaDir + "/" + strconv.Itoa(at.Year()) + "/" + randomStem() + ext
}

// flatten 统一转成 NRGBA：透明检查和 JPEG 编码都要它，顺便把长边缩到 maxEdge。
func flatten(img image.Image, maxEdge int) *image.NRGBA {
	b := img.Bounds()
	w, h := b.Dx(), b.Dy()
	nw, nh := fitSize(w, h, maxEdge)
	dst := image.NewNRGBA(image.Rect(0, 0, nw, nh))
	if nw == w && nh == h {
		imagedraw.Draw(dst, dst.Bounds(), img, b.Min, imagedraw.Src)
		return dst
	}
	xdraw.CatmullRom.Scale(dst, dst.Bounds(), img, b, xdraw.Src, nil)
	return dst
}

func fitSize(w, h, maxEdge int) (int, int) {
	longest := max(w, h)
	if longest <= maxEdge {
		return w, h
	}
	scale := float64(maxEdge) / float64(longest)
	return max(1, int(math.Round(float64(w)*scale))), max(1, int(math.Round(float64(h)*scale)))
}

func hasAlpha(img *image.NRGBA) bool {
	for y := 0; y < img.Rect.Dy(); y++ {
		row := img.Pix[y*img.Stride : y*img.Stride+img.Rect.Dx()*4]
		for x := 3; x < len(row); x += 4 {
			if row[x] != 0xFF {
				return true
			}
		}
	}
	return false
}
