package media

import (
	"errors"
	"testing"
)

func TestRewriteRefsRelocatesRelativeImagesOnly(t *testing.T) {
	body := "正文\n" +
		"![原型](图片/原型.png)\n" +
		"![共享](../共享/图 1.png?x=1#frag)\n" +
		"<img src=\"图片/原型.png\" alt=\"a\">\n" +
		"![内部](media/2026/a.png)\n" +
		"![内部二](./.bonbon-notes/media/2026/b.png)\n" +
		"![封面](covers/c.png)\n" +
		"![外链](https://example.com/a.png)\n" +
		"![数据](data:image/png;base64,AAAA)\n" +
		"![协议](//cdn.example.com/a.png)\n" +
		"![根](/root.png)\n" +
		"```md\n![示例](../../outside.png)\n```\n" +
		"行内 `![示例](../../outside.png)` 与 <!-- ![示例](../../outside.png) -->\n"

	got, err := RewriteRefs(body, "工作/需求.md", "归档/需求.md", nil)
	if err != nil {
		t.Fatalf("RewriteRefs() error = %v", err)
	}
	want := "正文\n" +
		"![原型](../%E5%B7%A5%E4%BD%9C/%E5%9B%BE%E7%89%87/%E5%8E%9F%E5%9E%8B.png)\n" +
		"![共享](../共享/图 1.png?x=1#frag)\n" +
		"<img src=\"../%E5%B7%A5%E4%BD%9C/%E5%9B%BE%E7%89%87/%E5%8E%9F%E5%9E%8B.png\" alt=\"a\">\n" +
		"![内部](media/2026/a.png)\n" +
		"![内部二](./.bonbon-notes/media/2026/b.png)\n" +
		"![封面](covers/c.png)\n" +
		"![外链](https://example.com/a.png)\n" +
		"![数据](data:image/png;base64,AAAA)\n" +
		"![协议](//cdn.example.com/a.png)\n" +
		"![根](/root.png)\n" +
		"```md\n![示例](../../outside.png)\n```\n" +
		"行内 `![示例](../../outside.png)` 与 <!-- ![示例](../../outside.png) -->\n"
	if got != want {
		t.Fatalf("RewriteRefs() =\n%s\nwant:\n%s", got, want)
	}
}

func TestRewriteRefsPreservesReferencesWhoseRelativePositionStays(t *testing.T) {
	body := "![a](./图片/a.png)\n" +
		"![b](../共享/b.png)\n" +
		"![c](%E5%9B%BE%E7%89%87/c.png \"标题\")\n"
	move := func(old string) (string, bool) {
		if old == "工作/项目" {
			return "归档/项目", true
		}
		if old == "工作/项目/图片/a.png" {
			return "归档/项目/图片/a.png", true
		}
		if old == "工作/项目/图片/c.png" {
			return "归档/项目/图片/c.png", true
		}
		return "", false
	}
	// body 里的 b 指向 工作/共享/b.png，不在移动集合，需要相对新位置重算；a/c 在移动的文件夹内，原样保留。
	got, err := RewriteRefs(body, "工作/项目/需求.md", "归档/项目/需求.md", move)
	if err != nil {
		t.Fatalf("RewriteRefs() error = %v", err)
	}
	want := "![a](./图片/a.png)\n" +
		"![b](../../%E5%B7%A5%E4%BD%9C/%E5%85%B1%E4%BA%AB/b.png)\n" +
		"![c](%E5%9B%BE%E7%89%87/c.png \"标题\")\n"
	if got != want {
		t.Fatalf("RewriteRefs() =\n%s\nwant:\n%s", got, want)
	}
}

func TestRewriteRefsEncodesSegmentsOnceAndKeepsSuffix(t *testing.T) {
	body := "![a](%E5%9B%BE%E7%89%87/%E5%8E%9F.png)\n" +
		"![b](%2520.png)\n" +
		"![c](a%2Fb.png)\n" +
		"![d](a.png?x=%20#f)\n"
	got, err := RewriteRefs(body, "工作/n.md", "归档/n.md", nil)
	if err != nil {
		t.Fatalf("RewriteRefs() error = %v", err)
	}
	want := "![a](../%E5%B7%A5%E4%BD%9C/%E5%9B%BE%E7%89%87/%E5%8E%9F.png)\n" +
		"![b](../%E5%B7%A5%E4%BD%9C/%2520.png)\n" +
		"![c](../%E5%B7%A5%E4%BD%9C/a%252Fb.png)\n" +
		"![d](../%E5%B7%A5%E4%BD%9C/a.png?x=%20#f)\n"
	if got != want {
		t.Fatalf("RewriteRefs() =\n%s\nwant:\n%s", got, want)
	}
}

func TestRewriteRefsBlockedByUnsafeRelativeReferences(t *testing.T) {
	cases := []struct {
		name string
		body string
	}{
		{"escapes root", "![x](../outside.png)\n"},
		{"empty after dot slash", "![x](./)\n"},
		{"escapes after normalize", "![x](sub/../../outside.png)\n"},
		{"html escapes", "<img src=\"../../outside.png\">\n"},
		{"encoded parent escapes", "![x](%2E%2E/outside.png)\n"},
		{"query only", "![x](?v=1.png)\n"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := RewriteRefs(tc.body, "n.md", "b/n.md", nil); !errors.Is(err, ErrReferenceUnsafe) {
				t.Fatalf("RewriteRefs() error = %v, want ErrReferenceUnsafe", err)
			}
		})
	}
	// 代码与注释里的无效相对引用不解析，也不阻止；普通文本与空 src 保持原样。
	body := "```\n![x](../../outside.png)\n```\n`![x](../../outside.png)`\n<!-- ![x](../../outside.png) -->\n<img src=\"\">\n"
	got, err := RewriteRefs(body, "n.md", "b/n.md", nil)
	if err != nil || got != body {
		t.Fatalf("RewriteRefs(skipped) = %q, %v; want unchanged, nil", got, err)
	}
}

func TestRefsIntoMatchesResourceInsideFolderBySegments(t *testing.T) {
	body := "![a](项目/图片/a.png)\n" +
		"![b](../共享/b.png)\n" +
		"![内](media/x.png)\n" +
		"![外](https://example.com/工作/项目/a.png)\n" +
		"![逃](../../out.png)\n" +
		"```\n![代码](项目/图片/a.png)\n```\n"
	if !RefsInto(body, "工作/计划.md", []string{"工作/项目"}) {
		t.Error("RefsInto(工作/项目) = false, want true")
	}
	if !RefsInto(body, "工作/计划.md", []string{"共享"}) {
		t.Error("RefsInto(共享) = false, want true")
	}
	if RefsInto(body, "工作/计划.md", []string{"工作/项目备份"}) {
		t.Error("RefsInto(工作/项目备份) = true, want false for sibling name")
	}
	if RefsInto(body, "工作/计划.md", []string{"工作/项"}) {
		t.Error("RefsInto(工作/项) = true, want false for partial segment")
	}
	if RefsInto(body, "工作/计划.md", []string{"其他"}) {
		t.Error("RefsInto(其他) = true, want false")
	}
}
