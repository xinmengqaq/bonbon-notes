// Package tags 是标签规则的唯一出处：什么算合法标签、怎么去重、全库怎么汇总。
// 标签存在 note 的 frontmatter 里，这里不读写文件。
package tags

import (
	"errors"
	"sort"
	"strings"
	"unicode"
	"unicode/utf8"
)

// MaxLen 是单个标签的 rune 上限；调小会让已有超长标签在下次保存时被拒。
const MaxLen = 24

var (
	ErrTooLong = errors.New("tags: the tag is too long")
	ErrInvalid = errors.New("tags: the tag contains characters that are not allowed")
)

// Clean 把页面给的一批标签变成能写盘的版本：去首尾空白、丢空串、去重，保留第一次出现的顺序。
// 成功时返回值不是 nil：没有标签时是 []string{}，页面上才是空数组而不是 null。
func Clean(in []string) ([]string, error) {
	out := make([]string, 0, len(in))
	seen := make(map[string]bool, len(in))
	for _, raw := range in {
		tag := strings.TrimSpace(raw)
		if tag == "" {
			continue
		}
		if utf8.RuneCountInString(tag) > MaxLen {
			return nil, ErrTooLong
		}
		if hasInvalid(tag) {
			return nil, ErrInvalid
		}
		if seen[tag] {
			continue
		}
		seen[tag] = true
		out = append(out, tag)
	}
	return out, nil
}

// U+2028 / U+2029 是行分隔符，unicode.IsControl 不认它们，但写进 YAML 会把一行断开。
func hasInvalid(s string) bool {
	for _, r := range s {
		if unicode.IsControl(r) || r == '\u2028' || r == '\u2029' {
			return true
		}
	}
	return false
}

// Count 是全库汇总里的一项：标签名和带它的笔记篇数。
type Count struct {
	Tag   string
	Notes int
}

// Summary 按「篇」统计：同一篇里重复的标签只算一次，空标签跳过。
// 它不校验也不改调用方的标签——坏标签照样汇总，校验归 Clean。
func Summary(notes [][]string) []Count {
	counts := make(map[string]int, len(notes))
	out := make([]Count, 0, len(notes))
	for _, list := range notes {
		seen := make(map[string]bool, len(list))
		for _, raw := range list {
			tag := strings.TrimSpace(raw)
			if tag == "" || seen[tag] {
				continue
			}
			seen[tag] = true
			if at, ok := counts[tag]; ok {
				out[at].Notes++
				continue
			}
			counts[tag] = len(out)
			out = append(out, Count{Tag: tag, Notes: 1})
		}
	}
	// 稳定排序：篇数相同的保持第一次出现的顺序。
	sort.SliceStable(out, func(i, j int) bool { return out[i].Notes > out[j].Notes })
	return out
}
