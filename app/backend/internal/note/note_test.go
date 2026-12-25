package note

import (
	"errors"
	"slices"
	"strings"
	"testing"
	"time"
)

var mod = time.Date(2026, 12, 11, 14, 20, 0, 0, time.UTC)

func TestParseReadsFencedFrontmatter(t *testing.T) {
	src := "---\n" +
		"id: 7f3a2c\n" +
		"cover: covers/7f3a2c.webp\n" +
		"created: 2026-12-01T09:00:00Z\n" +
		"updated: 2026-12-11T14:20:00Z\n" +
		"tags: [日记, 家里]\n" +
		"---\n" +
		"\n今天妈又提起那年的事。\n"

	got := Parse("旧事/三月.md", []byte(src), mod)

	if got.Cover != "covers/7f3a2c.webp" {
		t.Errorf("cover = %q", got.Cover)
	}
	if got.Title != "三月" || got.Path != "旧事/三月.md" {
		t.Errorf("title/path = %q/%q", got.Title, got.Path)
	}
	if !slices.Equal(got.Tags, []string{"日记", "家里"}) {
		t.Errorf("tags = %v", got.Tags)
	}
	if got.Body != "\n今天妈又提起那年的事。\n" {
		t.Errorf("body = %q, want it without the frontmatter", got.Body)
	}
	if got.MTime != mod.UnixMilli() {
		t.Errorf("mtime = %d, want %d", got.MTime, mod.UnixMilli())
	}
	for _, key := range []string{"id", "created", "updated"} {
		if _, ok := got.extra[key]; !ok {
			t.Errorf("legacy key %q must stay in extra for rendering", key)
		}
	}
}

func TestParseAcceptsBlockTagsAndIgnoresOtherKeys(t *testing.T) {
	src := "---\nid: abc\nobsidian: true\ntags:\n  - 日记\n  - 家里\n---\n正文\n"

	got := Parse("notes/x.md", []byte(src), mod)

	if !slices.Equal(got.Tags, []string{"日记", "家里"}) || got.Body != "正文\n" {
		t.Errorf("got tags=%v body=%q", got.Tags, got.Body)
	}
	if got, _ := got.extra["id"].(string); got != "abc" {
		t.Errorf("legacy id = %q, want it kept as an unknown key", got)
	}
}

func TestParseHandlesCRLFAndBOM(t *testing.T) {
	src := "\xef\xbb\xbf---\r\nid: abc\r\n---\r\n第一行\r\n"

	got := Parse("notes/a.md", []byte(src), mod)

	if got.Body != "第一行\r\n" {
		t.Errorf("body = %q", got.Body)
	}
}

func TestParseWithoutFrontmatterKeepsEverythingAsBody(t *testing.T) {
	src := "想到就写。\n"
	got := Parse("notes/随手记.md", []byte(src), mod)

	if got.Body != src || got.Title != "随手记" || got.Path != "notes/随手记.md" {
		t.Errorf("title=%q path=%q body=%q", got.Title, got.Path, got.Body)
	}
	if got.Tags == nil || len(got.Tags) != 0 {
		t.Errorf("tags = %v, want an empty slice so the wire carries []", got.Tags)
	}
	if got.Cover != "" || len(got.extra) != 0 {
		t.Errorf("plain body gained metadata: cover=%q extra=%v", got.Cover, got.extra)
	}
}

func TestParseKeepsAFileWithBrokenFrontmatter(t *testing.T) {
	for name, src := range map[string]string{
		"bad yaml": "---\nid: [unclosed\n---\n正文\n",
		"unclosed": "---\nid: abc\n正文\n",
	} {
		t.Run(name, func(t *testing.T) {
			got := Parse("notes/x.md", []byte(src), mod)
			if got.Body != src {
				t.Errorf("body = %q, want the whole file", got.Body)
			}
			if got.extra != nil {
				t.Errorf("broken frontmatter leaked into extra: %v", got.extra)
			}
		})
	}
}

func TestParseStripsMdCaseInsensitively(t *testing.T) {
	if got := Parse("notes/Note.MD", []byte("x"), time.Time{}).Title; got != "Note" {
		t.Errorf("title = %q", got)
	}
}

func TestParseNormalizesCoverToSlashes(t *testing.T) {
	got := Parse("notes/a.md", []byte("---\ncover: \"covers\\\\a.webp\"\n---\n"), mod)
	if got.Cover != "covers/a.webp" {
		t.Errorf("cover = %q", got.Cover)
	}
}

func TestParseTreatsLooseDashesAsBody(t *testing.T) {
	src := "标题\n\n---\n\n正文\n"
	if got := Parse("notes/a.md", []byte(src), time.Time{}); got.Body != src {
		t.Errorf("body = %q, want the whole file", got.Body)
	}
}

func TestParseEmptyFrontmatterIsFine(t *testing.T) {
	got := Parse("notes/a.md", []byte("---\n---\n正文"), mod)
	if got.Body != "正文" {
		t.Errorf("body=%q", got.Body)
	}
	if strings.Contains(got.Body, "---") {
		t.Error("the fence leaked into the body")
	}
	got.Body = "新正文"
	if out := string(got.RenderBody()); out != "---\n---\n新正文" {
		t.Errorf("RenderBody() = %q, want the empty frontmatter kept", out)
	}
}

func TestParseDoesNotEndOnAnIndentedFence(t *testing.T) {
	src := "---\n" +
		"summary: |\n" +
		"  line one\n" +
		"  ---\n" +
		"  line three\n" +
		"id: abc\n" +
		"---\n正文\n"
	n := Parse("notes/a.md", []byte(src), mod)
	if n.Body != "正文\n" {
		t.Errorf("body = %q", n.Body)
	}
	want := "line one\n---\nline three\n"
	if got, _ := n.extra["summary"].(string); got != want {
		t.Errorf("summary = %q, want %q", got, want)
	}

	out, err := Render(n)
	if err != nil {
		t.Fatal(err)
	}
	again := Parse("notes/a.md", out, mod)
	if got, _ := again.extra["summary"].(string); got != want {
		t.Errorf("summary after Render = %q, want %q", got, want)
	}
	if again.Body != "正文\n" {
		t.Errorf("body after Render = %q", again.Body)
	}
	if got, _ := again.extra["id"].(string); got != "abc" {
		t.Errorf("legacy id after Render = %q, want it kept as an unknown key", got)
	}
}

func TestParseKeepsFrontmatterWithUnreadableKeysAsBody(t *testing.T) {
	meta := "meta:\n  a: 1\n  a: 2\nfoo: bar"
	if _, ok := otherKeys(meta); ok {
		t.Fatal("otherKeys accepted a frontmatter it cannot re-emit")
	}
	src := "---\n" + meta + "\n---\n正文\n"
	if got := Parse("notes/a.md", []byte(src), mod); got.Body != src {
		t.Errorf("body = %q, want the whole file", got.Body)
	}
}

func TestRenderWritesTheBodyBackWithFrontmatter(t *testing.T) {
	src := "---\n" +
		"id: 7f3a2c\n" +
		"cover: covers/7f3a2c.webp\n" +
		"created: 2026-12-01T09:00:00Z\n" +
		"updated: 2026-12-11T14:20:00Z\n" +
		"tags: [日记, 家里]\n" +
		"obsidian: true\n" +
		"aliases:\n  - 三月\n" +
		"---\n" +
		"\n旧正文\n"
	n := Parse("旧事/三月.md", []byte(src), mod)
	n.Body = "\n新正文\n"
	n.Tags = []string{"日记"}

	out, err := Render(n)
	if err != nil {
		t.Fatal(err)
	}
	again := Parse("旧事/三月.md", out, mod)
	if again.Cover != "covers/7f3a2c.webp" {
		t.Errorf("cover = %q", again.Cover)
	}
	if got, _ := again.extra["id"].(string); got != "7f3a2c" {
		t.Errorf("legacy id after Render = %q, want it kept as an unknown key", got)
	}
	if !slices.Equal(again.Tags, []string{"日记"}) {
		t.Errorf("tags = %v", again.Tags)
	}
	if again.Body != "\n新正文\n" {
		t.Errorf("body = %q", again.Body)
	}
	// 旧版本写的时间字段现在按未知键处理，元数据重写时原样保留。
	for _, want := range []string{"created: 2026-12-01T09:00:00Z\n", "updated: 2026-12-11T14:20:00Z\n"} {
		if !strings.Contains(string(out), want) {
			t.Errorf("rendered frontmatter lost %q:\n%s", want, out)
		}
	}
	// 别的工具写的键也要留着，否则用户换回 Obsidian 就丢了元数据。
	for _, key := range []string{"obsidian: true", "aliases:", "三月"} {
		if !strings.Contains(string(out), key) {
			t.Errorf("rendered frontmatter lost %q:\n%s", key, out)
		}
	}
}

func TestRenderKeepsPlainBodyWhenThereIsNoUserMetadata(t *testing.T) {
	n := Parse("notes/随手记.md", []byte("想到就写。\n"), mod)
	n.Body = "改过了。\n"

	out, err := Render(n)
	if err != nil {
		t.Fatal(err)
	}
	if string(out) != "改过了。\n" {
		t.Errorf("Render() = %q, want the plain body without a fence", out)
	}

	n.Tags = []string{"日记"}
	out, err = Render(n)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(string(out), "---\n") || strings.Contains(string(out), "id:") ||
		strings.Contains(string(out), "created:") || strings.Contains(string(out), "updated:") {
		t.Errorf("Render() with tags = %q, want tags only, no identity or times", out)
	}
	again := Parse("notes/随手记.md", out, mod)
	if again.Body != "改过了。\n" || !slices.Equal(again.Tags, []string{"日记"}) {
		t.Errorf("body/tags = %q/%v", again.Body, again.Tags)
	}
}

// 只改正文时保留原 frontmatter 的原始字节：注释、键序、旧时间字段、BOM 与换行都不动。
func TestRenderBodyKeepsRawFrontmatter(t *testing.T) {
	src := "\ufeff---\r\n" +
		"# 用户注释\r\n" +
		"updated: 2026-12-11T14:20:00Z\r\n" +
		"id: 7f3a2c\r\n" +
		"created: 2026-12-01T09:00:00Z\r\n" +
		"---\r\n\r\n旧正文\r\n"
	n := Parse("notes/a.md", []byte(src), mod)
	n.Body = "\n新正文\n"

	want := "\ufeff---\r\n# 用户注释\r\nupdated: 2026-12-11T14:20:00Z\r\nid: 7f3a2c\r\ncreated: 2026-12-01T09:00:00Z\r\n---\r\n\n新正文\n"
	if got := string(n.RenderBody()); got != want {
		t.Errorf("RenderBody() =\n%q\nwant\n%q", got, want)
	}
}

func TestRenderBodyWithoutFrontmatterDoesNotAddOne(t *testing.T) {
	for name, src := range map[string]string{
		"plain":  "想到就写。\n",
		"broken": "---\nid: [unclosed\n---\n正文\n",
	} {
		t.Run(name, func(t *testing.T) {
			n := Parse("notes/a.md", []byte(src), mod)
			n.Body = "改过的正文\n"
			if got := string(n.RenderBody()); got != "改过的正文\n" {
				t.Errorf("RenderBody() = %q, want the new body only", got)
			}
		})
	}
}

func TestRenderBodyAddsNewlineAfterFenceAtEOF(t *testing.T) {
	n := Parse("notes/a.md", []byte("---\nid: abc\n---"), mod)
	n.Body = "正文"
	if got := string(n.RenderBody()); got != "---\nid: abc\n---\n正文" {
		t.Errorf("RenderBody() = %q", got)
	}
}

func TestRenderKeepsABrokenFrontmatterAsBody(t *testing.T) {
	src := "---\nid: [unclosed\n---\n正文\n"
	n := Parse("notes/坏掉.md", []byte(src), mod)
	n.Body += "补一句\n"

	out, err := Render(n)
	if err != nil {
		t.Fatal(err)
	}
	again := Parse("notes/坏掉.md", out, mod)
	if again.Body != src+"补一句\n" {
		t.Errorf("body = %q", again.Body)
	}
}

func TestParseDoesNotInventTimes(t *testing.T) {
	got := Parse("notes/旧.md", []byte("正文"), mod)
	if got.MTime != mod.UnixMilli() {
		t.Errorf("mtime = %d, want %d", got.MTime, mod.UnixMilli())
	}
	for _, key := range []string{"created", "updated"} {
		if _, ok := got.extra[key]; ok {
			t.Errorf("plain body must not gain legacy key %q", key)
		}
	}
	if strings.Contains(string(got.RenderBody()), "created") || strings.Contains(string(got.RenderBody()), "updated") {
		t.Error("a plain body must stay plain")
	}
}

func TestIndexEntryDropsRawFrontmatter(t *testing.T) {
	got := Parse("notes/a.md", []byte("---\nid: abc\ntags: [日记]\n---\n正文\n"), mod).IndexEntry()
	if got.Body != "" || got.prefix != "" || got.extra != nil {
		t.Errorf("indexed note kept raw fields: body=%q prefix=%q extra=%v", got.Body, got.prefix, got.extra)
	}
	if got.Preview() != "正文\n" {
		t.Errorf("preview = %q, want 正文", got.Preview())
	}
}

func TestCleanTitleRejectsAnEmptyTitle(t *testing.T) {
	for _, in := range []string{"", "   ", "\t\n", "...", " . . "} {
		if got, err := CleanTitle(in); !errors.Is(err, ErrTitleEmpty) {
			t.Errorf("CleanTitle(%q) = %q, %v; want ErrTitleEmpty", in, got, err)
		}
	}
}

func TestCleanTitleLengthBoundary(t *testing.T) {
	atLimit := strings.Repeat("字", MaxTitleLen)
	if got, err := CleanTitle(atLimit); err != nil || got != atLimit {
		t.Errorf("CleanTitle(80 runes) = %q, %v", got, err)
	}
	tooLong := strings.Repeat("字", MaxTitleLen+1)
	if _, err := CleanTitle(tooLong); !errors.Is(err, ErrTitleTooLong) {
		t.Errorf("CleanTitle(81 runes) err = %v, want ErrTitleTooLong", err)
	}
}

func TestCleanTitleReplacesWhatWindowsForbids(t *testing.T) {
	if got, err := CleanTitle(`旧事/三月:上\下*?"<>|`); err != nil || got != "旧事-三月-上-下------" {
		t.Errorf("CleanTitle() = %q, %v", got, err)
	}
	if got, err := CleanTitle("a\tb\r\nc"); err != nil || got != "a-b--c" {
		t.Errorf("control characters = %q, %v", got, err)
	}
}

func TestCleanTitleDropsTrailingDotsAndSpaces(t *testing.T) {
	if got, err := CleanTitle("  三月. . "); err != nil || got != "三月" {
		t.Errorf("CleanTitle() = %q, %v", got, err)
	}
}

func TestCleanTitleEscapesReservedDeviceNames(t *testing.T) {
	for _, in := range []string{"CON", "con", "Aux", "NUL", "COM1", "lpt9", "Com5", "COM1."} {
		if got, err := CleanTitle(in); err != nil || got != strings.TrimSuffix(in, ".")+"-" {
			t.Errorf("CleanTitle(%q) = %q, %v; want a trailing dash", in, got, err)
		}
	}
	for _, in := range []string{"CONSOLE", "COM0", "COM10", "LPT0", "con -"} {
		if got, err := CleanTitle(in); err != nil || got != in {
			t.Errorf("CleanTitle(%q) = %q, %v; want it untouched", in, got, err)
		}
	}
}

func TestFileRelAddsNumbersInTheSameFolder(t *testing.T) {
	taken := map[string]bool{}
	isTaken := func(candidate string) bool { return taken[candidate] }

	if got := FileRel("旧事/三月.md", "三月", isTaken); got != "旧事/三月.md" {
		t.Errorf("a free name = %q", got)
	}
	taken["旧事/三月.md"] = true
	if got := FileRel("旧事/三月.md", "三月", isTaken); got != "旧事/三月 (2).md" {
		t.Errorf("first collision = %q", got)
	}
	taken["旧事/三月 (2).md"] = true
	if got := FileRel("旧事/三月.md", "三月", isTaken); got != "旧事/三月 (3).md" {
		t.Errorf("second collision = %q", got)
	}
	if got := FileRel("待办.md", "待办", isTaken); got != "待办.md" {
		t.Errorf("a note at the root = %q", got)
	}
}
