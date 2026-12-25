package note

import (
	"bytes"
	"strings"
	"time"

	"go.yaml.in/yaml/v3"
)

const fence = "---"

// ours 是 Parse 认得的 frontmatter 键，Render 写回时自己重写这些，剩下的原样带上。
// id / created / updated 不再属于应用字段：旧文件里已有的按未知键原样保留。
var ours = []string{"cover", "tags"}

func Parse(rel string, data []byte, mod time.Time) Note {
	rel = strings.ReplaceAll(rel, `\`, "/")
	n := Note{Title: Title(rel), Path: rel, Body: string(data)}
	if !mod.IsZero() {
		n.MTime = mod.UnixMilli()
	}
	if meta, body, prefix, ok := splitFrontmatter(n.Body); ok {
		var m Meta
		if err := yaml.Unmarshal([]byte(meta), &m); err == nil {
			// 读不出别的键就当整段 frontmatter 坏了：写回时不能把它们静默丢掉。
			if extra, ok := otherKeys(meta); ok {
				// prefix 是原文件字符串的子串；克隆后只保留 frontmatter 字节，不拖住整篇正文。
				n.Meta, n.Body, n.prefix = m, body, strings.Clone(prefix)
				n.extra = extra
			}
		}
	}
	if n.Cover != "" {
		n.Cover = strings.ReplaceAll(n.Cover, `\`, "/")
	}
	if n.Tags == nil {
		n.Tags = []string{}
	}
	return n
}

// RenderBody 只替换正文：保留原 frontmatter 的原始字节，不重排键、不丢注释；
// 没有有效 frontmatter（含坏 frontmatter）时只写正文，不补围栏。
func (n Note) RenderBody() []byte {
	if n.prefix == "" {
		return []byte(n.Body)
	}
	if n.Body != "" && !strings.HasSuffix(n.prefix, "\n") {
		return []byte(n.prefix + "\n" + n.Body)
	}
	return []byte(n.prefix + n.Body)
}

// Render 把 Note 写成磁盘上的 md：frontmatter + 正文；没有要写的键时只输出正文。
// 别的工具写的键值会带上，但 YAML 重新输出，注释和原来的行序不保留。
func Render(n Note) ([]byte, error) {
	m := make(map[string]any, len(n.extra)+2)
	for k, v := range n.extra {
		m[k] = v
	}
	if n.Cover != "" {
		m["cover"] = n.Cover
	}
	if len(n.Tags) > 0 {
		m["tags"] = n.Tags
	}
	if len(m) == 0 {
		return []byte(n.Body), nil
	}
	var front bytes.Buffer
	enc := yaml.NewEncoder(&front)
	enc.SetIndent(2)
	if err := enc.Encode(m); err != nil {
		return nil, err
	}
	if err := enc.Close(); err != nil {
		return nil, err
	}

	var b bytes.Buffer
	b.WriteString(fence + "\n")
	b.Write(front.Bytes())
	b.WriteString(fence + "\n")
	b.WriteString(n.Body)
	return b.Bytes(), nil
}

func otherKeys(meta string) (map[string]any, bool) {
	var all map[string]any
	if err := yaml.Unmarshal([]byte(meta), &all); err != nil {
		return nil, false
	}
	for _, k := range ours {
		delete(all, k)
	}
	return all, true
}

// isFence 要求围栏在第 0 列：YAML 块标量里的缩进 `---` 是内容，不是围栏。
func isFence(line string) bool {
	return strings.TrimRight(line, " \t\r") == fence
}

// splitFrontmatter 拆出 frontmatter 原文、正文与原始前缀（含 BOM、围栏及围栏后的换行）。
func splitFrontmatter(raw string) (meta, body, prefix string, ok bool) {
	start := 0
	if strings.HasPrefix(raw, "\ufeff") {
		start = len("\ufeff")
	}
	line, rest, found := strings.Cut(raw[start:], "\n")
	if !found || !isFence(line) {
		return "", raw, "", false
	}
	metaStart := start + len(line) + 1
	pos := metaStart
	for {
		line, after, found := strings.Cut(rest, "\n")
		lineStart := pos
		lineEnd := pos + len(line)
		if isFence(line) {
			bodyStart := lineEnd
			if found {
				bodyStart++
			}
			return raw[metaStart:lineStart], raw[bodyStart:], raw[:bodyStart], true
		}
		if !found {
			return "", raw, "", false
		}
		pos = lineEnd + 1
		rest = after
	}
}
