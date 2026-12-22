package media

import (
	"errors"
	"net/url"
	"runtime"
	"slices"
	"strings"
	"unicode/utf8"
)

// ErrReferenceUnsafe 表示正文里的相对图片引用无法安全解析或重定位；
// 调用方据此在写盘前阻止整批操作，不能把引用静默改坏。
var ErrReferenceUnsafe = errors.New("media: relative image reference cannot be safely relocated")

// 与前端 features/image/url.ts 的两轨前缀和图片扫描规则保持一致：
// 内部媒体按库根寻址，其余相对引用按引用笔记所在目录解析。
var internalMediaPrefixes = []string{"media/", "covers/", ".bonbon-notes/media/", ".bonbon-notes/covers/"}

type imageURL struct {
	url   string
	start int
	end   int
}

type refKind int

const (
	refAbsolute refKind = iota
	refInternal
	refExternal
)

type resolvedRef struct {
	kind   refKind
	segs   []string
	suffix string
}

// RewriteRefs 为从 oldRel 移到或复制到 newRel 的笔记改写正文相对图片引用。
// move 把同一批里一起移动/复制的旧库根相对路径映射到新路径（ok=false 表示留在原位）；
// 绝对地址与内部媒体引用不改，新旧相对偏移相同的引用保留原写法（含 ./ 与编码/后缀）。
// 任一外部相对引用无法解析或重定位时返回 ErrReferenceUnsafe。
func RewriteRefs(body, oldRel, newRel string, move func(oldPath string) (newPath string, ok bool)) (string, error) {
	if oldRel == newRel {
		return body, nil
	}
	urls := imageURLs(body)
	if len(urls) == 0 {
		return body, nil
	}
	oldDir := noteDirSegments(oldRel)
	newDir := noteDirSegments(newRel)
	var b strings.Builder
	b.Grow(len(body))
	at := 0
	for _, item := range urls {
		next, err := relocatedURL(item.url, oldDir, newDir, move)
		if err != nil {
			return "", err
		}
		b.WriteString(body[at:item.start])
		b.WriteString(next)
		at = item.end
	}
	b.WriteString(body[at:])
	return b.String(), nil
}

func relocatedURL(raw string, oldDir, newDir []string, move func(string) (string, bool)) (string, error) {
	res, ok := resolveRefURL(raw, oldDir)
	if !ok {
		return "", ErrReferenceUnsafe
	}
	if res.kind != refExternal {
		return raw, nil
	}
	mapped := res.segs
	if move != nil {
		if next, changed := move(strings.Join(res.segs, "/")); changed {
			segs := normalizeSegments(strings.Split(strings.ReplaceAll(next, `\`, "/"), "/"), nil)
			if segs == nil || len(segs) == 0 {
				return "", ErrReferenceUnsafe
			}
			mapped = segs
		}
	}
	oldRel := relativeSegments(oldDir, res.segs)
	newRel := relativeSegments(newDir, mapped)
	if slices.Equal(oldRel, newRel) {
		return raw, nil
	}
	encoded := make([]string, len(newRel))
	for i, seg := range newRel {
		encoded[i] = encodeURISegment(seg)
	}
	return strings.Join(encoded, "/") + res.suffix, nil
}

// RefsInto 报告正文里是否有外部轨相对图片引用解析到 folders 内的资源。
// 绝对地址、内部媒体引用与无法解析的引用不计入；目录按段比较（Windows 不区分大小写）。
func RefsInto(body, noteRel string, folders []string) bool {
	var wanted [][]string
	for _, folder := range folders {
		segs := normalizeSegments(strings.Split(strings.ReplaceAll(folder, `\`, "/"), "/"), nil)
		if len(segs) > 0 {
			wanted = append(wanted, segs)
		}
	}
	if len(wanted) == 0 {
		return false
	}
	dir := noteDirSegments(noteRel)
	for _, item := range imageURLs(body) {
		res, ok := resolveRefURL(item.url, dir)
		if !ok || res.kind != refExternal {
			continue
		}
		for _, folder := range wanted {
			if len(res.segs) > len(folder) && pathHasPrefix(res.segs, folder) {
				return true
			}
		}
	}
	return false
}

func pathHasPrefix(segs, prefix []string) bool {
	if len(segs) < len(prefix) {
		return false
	}
	for i := range prefix {
		if !sameRefSegment(segs[i], prefix[i]) {
			return false
		}
	}
	return true
}

func sameRefSegment(a, b string) bool {
	if runtime.GOOS == "windows" {
		return strings.EqualFold(a, b)
	}
	return a == b
}

func resolveRefURL(raw string, noteDir []string) (resolvedRef, bool) {
	if raw == "" || isAbsoluteRef(raw) {
		return resolvedRef{kind: refAbsolute}, true
	}
	pathPart, suffix := splitRefSuffix(raw)
	slashed := strings.ReplaceAll(pathPart, `\`, "/")
	slashed = stripDotSlash(slashed)
	if slashed == "" {
		return resolvedRef{}, false
	}
	if isInternalRefPath(slashed) {
		return resolvedRef{kind: refInternal, suffix: suffix}, true
	}
	segs := normalizeSegments(decodeRefSegments(slashed), noteDir)
	if segs == nil || len(segs) == 0 {
		return resolvedRef{}, false
	}
	return resolvedRef{kind: refExternal, segs: segs, suffix: suffix}, true
}

func isAbsoluteRef(s string) bool {
	if strings.HasPrefix(s, "//") || strings.HasPrefix(s, "/") {
		return true
	}
	if s == "" || !isASCIIAlpha(s[0]) {
		return false
	}
	for i := 1; i < len(s); i++ {
		c := s[i]
		if c == ':' {
			return true
		}
		if !isASCIIAlpha(c) && (c < '0' || c > '9') && c != '+' && c != '-' && c != '.' {
			return false
		}
	}
	return false
}

func isASCIIAlpha(c byte) bool {
	return c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z'
}

func splitRefSuffix(raw string) (string, string) {
	index := strings.IndexAny(raw, "?#")
	if index < 0 {
		return raw, ""
	}
	return raw[:index], raw[index:]
}

func stripDotSlash(s string) string {
	for strings.HasPrefix(s, "./") {
		s = s[2:]
	}
	return s
}

func isInternalRefPath(slashed string) bool {
	for _, prefix := range internalMediaPrefixes {
		if strings.HasPrefix(slashed, prefix) {
			return true
		}
	}
	return false
}

func decodeRefSegments(path string) []string {
	parts := strings.Split(path, "/")
	for i, seg := range parts {
		parts[i] = decodeRefSegment(seg)
	}
	return parts
}

func decodeRefSegment(seg string) string {
	if !strings.Contains(seg, "%") {
		return seg
	}
	decoded, err := url.PathUnescape(seg)
	if err != nil || !utf8.ValidString(decoded) {
		return seg
	}
	// %2F / %5C 解码成路径分隔符时按前端规则保留原段，避免一个编码段变成新目录层。
	if strings.ContainsAny(decoded, `/\`) {
		return seg
	}
	return decoded
}

func normalizeSegments(parts, base []string) []string {
	out := slices.Clone(base)
	for _, part := range parts {
		switch part {
		case "", ".":
			continue
		case "..":
			if len(out) == 0 {
				return nil
			}
			out = out[:len(out)-1]
		default:
			out = append(out, part)
		}
	}
	return out
}

func noteDirSegments(noteRel string) []string {
	parts := strings.Split(strings.ReplaceAll(noteRel, `\`, "/"), "/")
	if len(parts) > 0 {
		parts = parts[:len(parts)-1]
	}
	out := make([]string, 0, len(parts))
	for _, part := range parts {
		switch part {
		case "", ".":
			continue
		case "..":
			if len(out) > 0 {
				out = out[:len(out)-1]
			}
		default:
			out = append(out, part)
		}
	}
	return out
}

func relativeSegments(base, target []string) []string {
	common := 0
	for common < len(base) && common < len(target) && base[common] == target[common] {
		common++
	}
	out := make([]string, 0, len(base)-common+len(target)-common)
	for range len(base) - common {
		out = append(out, "..")
	}
	out = append(out, target[common:]...)
	return out
}

const uriComponentSafe = "-_.!~*'()"

func encodeURISegment(s string) string {
	var b strings.Builder
	b.Grow(len(s))
	const hex = "0123456789ABCDEF"
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c >= 'A' && c <= 'Z' || c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || strings.IndexByte(uriComponentSafe, c) >= 0 {
			b.WriteByte(c)
			continue
		}
		b.WriteByte('%')
		b.WriteByte(hex[c>>4])
		b.WriteByte(hex[c&0xf])
	}
	return b.String()
}

// imageURLs 与前端 imageUrls 一致：找真实 Markdown/HTML 图片 URL，跳过代码与注释；
// 只返回字节偏移，改写时其他字符原样保留。
