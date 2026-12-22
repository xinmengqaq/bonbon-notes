package note

import (
	"bytes"
	"strings"
	"time"

	"go.yaml.in/yaml/v3"
)

const fence = "---"

// ours 是 Parse 认得的 frontmatter 键，Render 写回时自己重写这些，剩下的原样带上。
var ours = []string{"id", "cover", "created", "updated", "tags"}

func Parse(rel string, data []byte, mod time.Time) Note {
	rel = strings.ReplaceAll(rel, `\`, "/")
	n := Note{Title: Title(rel), Path: rel, Body: string(data)}
	if !mod.IsZero() {
		n.MTime = mod.UnixMilli()
	}
	if meta, body, ok := splitFrontmatter(n.Body); ok {
		var m Meta
		if err := yaml.Unmarshal([]byte(meta), &m); err == nil {
			// 读不出别的键就当整段 frontmatter 坏了：写回时不能把它们静默丢掉。
			if extra, ok := otherKeys(meta); ok {
				n.Meta, n.Body = m, body
				n.extra = extra
			}
		}
	}
	if n.ID == "" {
		n.ID = DerivedID(rel)
	}
	if n.Created.IsZero() {
		n.Created = mod
	}
	if n.Updated.IsZero() {
		n.Updated = n.Created
	}
	if n.Cover != "" {
		n.Cover = strings.ReplaceAll(n.Cover, `\`, "/")
	}
	if n.Tags == nil {
		n.Tags = []string{}
	}
	return n
}

// Render 把 Note 写成磁盘上的 md：frontmatter + 正文。
// 别的工具写的键值会带上，但 YAML 重新输出，注释和原来的行序不保留。
func Render(n Note) ([]byte, error) {
	m := make(map[string]any, len(n.extra)+5)
	for k, v := range n.extra {
		m[k] = v
	}
	m["id"] = n.ID
	if n.Cover != "" {
		m["cover"] = n.Cover
	}
	m["created"] = stamp(n.Created)
	m["updated"] = stamp(n.Updated)
	if len(n.Tags) > 0 {
		m["tags"] = n.Tags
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

// stamp 是 frontmatter 里 created / updated 的写法：本地时区带偏移量，精确到秒。
// 读这篇 md 的人和别的软件不换算 UTC，所以偏移量必须写出来；不足一秒的部分来自文件系统时钟，
// Parse 读回后不参与任何判断，写出来只是噪声。
func stamp(t time.Time) time.Time {
	return t.Local().Truncate(time.Second)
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

func splitFrontmatter(s string) (meta, body string, ok bool) {
	s = strings.TrimPrefix(s, "\ufeff")
	line, rest, found := strings.Cut(s, "\n")
	if !found || !isFence(line) {
		return "", s, false
	}
	var metaLines []string
	for {
		line, after, found := strings.Cut(rest, "\n")
		if isFence(line) {
			return strings.Join(metaLines, "\n"), after, true
		}
		if !found {
			return "", s, false
		}
		metaLines = append(metaLines, line)
		rest = after
	}
}
