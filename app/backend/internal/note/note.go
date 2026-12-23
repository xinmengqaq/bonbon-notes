package note

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"path"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

// Note 是笔记模型，List() 读成它发给页面。
type Note struct {
	Meta
	Title string `json:"title"` // 页面显示的标题，只从文件名来
	Path  string `json:"path"`
	Body  string `json:"body"`
	// MTime 是文件的修改时间（Unix 毫秒）；SaveBody 拿它认出外部改动。
	MTime int64 `json:"mtime"`

	index *bodyIndex
	extra map[string]any // frontmatter 里别的工具写的键，Render 写回时带上
}

// Meta 是 frontmatter 里页面要用的字段；写回时保留别的工具写的键。
type Meta struct {
	ID      string    `json:"id" yaml:"id"`
	Cover   string    `json:"cover,omitempty" yaml:"cover"`
	Tags    []string  `json:"tags" yaml:"tags"`
	Created time.Time `json:"created" yaml:"created"`
	Updated time.Time `json:"updated" yaml:"updated"`
}

func Title(rel string) string {
	name := path.Base(strings.ReplaceAll(rel, `\`, "/"))
	return strings.TrimSuffix(name, path.Ext(name))
}

const MaxTitleLen = 80

var (
	ErrTitleEmpty   = errors.New("note: the title is empty")
	ErrTitleTooLong = errors.New("note: the title is too long")
)

// reserved 是 Windows 上不能直接当文件名 stem 的设备名。
var reserved = map[string]bool{"con": true, "prn": true, "aux": true, "nul": true}

// CleanTitle 把用户写的标题变成文件名去掉 .md 的 stem。
// 不改大小写之外的含义；超长只报错不截断，截断后的名字用户没起过。
func CleanTitle(title string) (string, error) {
	s := strings.TrimSpace(title)
	if s == "" {
		return "", ErrTitleEmpty
	}
	if utf8.RuneCountInString(s) > MaxTitleLen {
		return "", ErrTitleTooLong
	}
	var b strings.Builder
	b.Grow(len(s))
	for _, r := range s {
		if strings.ContainsRune(`/\:*?"<>|`, r) || unicode.IsControl(r) {
			b.WriteRune('-')
			continue
		}
		b.WriteRune(r)
	}
	// Windows 会悄悄吃掉结尾的点和空格，留着它们会让页面上的标题和真实文件名不一样。
	s = strings.TrimRight(b.String(), ". ")
	if s == "" {
		return "", ErrTitleEmpty
	}
	if isReserved(s) {
		s += "-"
	}
	return s, nil
}

func isReserved(s string) bool {
	lower := strings.ToLower(s)
	if reserved[lower] {
		return true
	}
	if len(lower) != 4 || (lower[:3] != "com" && lower[:3] != "lpt") {
		return false
	}
	return lower[3] >= '1' && lower[3] <= '9'
}

// FileRel 在 rel 所在目录里给 stem 找名字，被 taken 占用的依次试 (2)、(3)……
// taken 收到的是带目录的相对路径；大小写算不算占用由调用方决定。
func FileRel(rel, stem string, taken func(string) bool) string {
	dir := path.Dir(strings.ReplaceAll(rel, `\`, "/"))
	candidate := path.Join(dir, stem+".md")
	for i := 2; taken(candidate); i++ {
		candidate = path.Join(dir, stem+" ("+strconv.Itoa(i)+").md")
	}
	return candidate
}

// DerivedID 由相对路径派生，同一路径每次一样。
func DerivedID(rel string) string {
	sum := sha256.Sum256([]byte(strings.ReplaceAll(rel, `\`, "/")))
	return "d" + hex.EncodeToString(sum[:8])
}

// NewID 给新建和复制用：12 位随机 base32。不查重，撞了由调用方重抽。
func NewID() string {
	return rand.Text()[:12]
}
