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

	if got.ID != "7f3a2c" || got.Cover != "covers/7f3a2c.webp" {
		t.Errorf("id/cover = %q/%q", got.ID, got.Cover)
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
	if want := time.Date(2026, 12, 1, 9, 0, 0, 0, time.UTC); !got.Created.Equal(want) {
		t.Errorf("created = %v, want %v", got.Created, want)
	}
	if want := time.Date(2026, 12, 11, 14, 20, 0, 0, time.UTC); !got.Updated.Equal(want) {
		t.Errorf("updated = %v, want %v", got.Updated, want)
	}
}

func TestParseAcceptsBlockTagsAndIgnoresOtherKeys(t *testing.T) {
	src := "---\nid: abc\nobsidian: true\ntags:\n  - 日记\n  - 家里\n---\n正文\n"

	got := Parse("notes/x.md", []byte(src), mod)

	if got.ID != "abc" || !slices.Equal(got.Tags, []string{"日记", "家里"}) || got.Body != "正文\n" {
		t.Errorf("got id=%q tags=%v body=%q", got.ID, got.Tags, got.Body)
	}
}

func TestParseHandlesCRLFAndBOM(t *testing.T) {
	src := "\xef\xbb\xbf---\r\nid: abc\r\n---\r\n第一行\r\n"

	got := Parse("notes/a.md", []byte(src), mod)

	if got.ID != "abc" || got.Body != "第一行\r\n" {
		t.Errorf("id/body = %q/%q", got.ID, got.Body)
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
	if got.ID == "" {
		t.Fatal("a file without id must still get one")
	}
	if again := Parse("notes/随手记.md", []byte(src), mod); again.ID != got.ID {
		t.Errorf("the same path got two ids: %q, %q", got.ID, again.ID)
	}
	if other := Parse("notes/另一篇.md", []byte(src), mod); other.ID == got.ID {
		t.Errorf("two paths share the id %q", other.ID)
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
			if got.ID == "" {
				t.Error("no id")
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
	if got.Body != "正文" || got.ID == "" {
		t.Errorf("body=%q id=%q", got.Body, got.ID)
	}
	if strings.Contains(got.Body, "---") {
		t.Error("the fence leaked into the body")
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
	if n.ID != "abc" || n.Body != "正文\n" {
		t.Errorf("id/body = %q/%q", n.ID, n.Body)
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
	if again.ID != "abc" || again.Body != "正文\n" {
		t.Errorf("id/body after Render = %q/%q", again.ID, again.Body)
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
	n.Updated = time.Date(2026, 12, 12, 12, 0, 0, 0, time.UTC)

	out, err := Render(n)
	if err != nil {
		t.Fatal(err)
	}
	again := Parse("旧事/三月.md", out, mod)
	if again.ID != "7f3a2c" || again.Cover != "covers/7f3a2c.webp" {
		t.Errorf("id/cover = %q/%q", again.ID, again.Cover)
	}
	if !slices.Equal(again.Tags, []string{"日记", "家里"}) {
		t.Errorf("tags = %v", again.Tags)
	}
	if again.Body != "\n新正文\n" {
		t.Errorf("body = %q", again.Body)
	}
	if !again.Created.Equal(n.Created) || !again.Updated.Equal(n.Updated) {
		t.Errorf("created/updated = %v/%v", again.Created, again.Updated)
	}
	// 别的工具写的键要留着，否则用户换回 Obsidian 就丢了元数据。
	for _, key := range []string{"obsidian: true", "aliases:", "三月"} {
		if !strings.Contains(string(out), key) {
			t.Errorf("rendered frontmatter lost %q:\n%s", key, out)
		}
	}
}

func TestRenderGivesAFileWithoutFrontmatterOne(t *testing.T) {
	n := Parse("notes/随手记.md", []byte("想到就写。\n"), mod)
	n.Body = "改过了。\n"
	n.Updated = mod.Add(time.Hour)

	out, err := Render(n)
	if err != nil {
		t.Fatal(err)
	}
	again := Parse("notes/随手记.md", out, mod)
	if again.ID != n.ID {
		t.Errorf("id = %q, want the derived %q", again.ID, n.ID)
	}
	if again.Body != "改过了。\n" {
		t.Errorf("body = %q", again.Body)
	}
	if !again.Created.Equal(mod) {
		t.Errorf("created = %v, want the file mtime %v", again.Created, mod)
	}
	if !again.Updated.Equal(n.Updated) {
		t.Errorf("updated = %v, want %v", again.Updated, n.Updated)
	}
}

// md 是给人和别的软件读的：时间按这台机器的时区写、带偏移量、不带小数。
func TestRenderWritesLocalTimeToTheSecond(t *testing.T) {
	previous := time.Local
	time.Local = time.FixedZone("UTC+8", 8*60*60)
	defer func() { time.Local = previous }()

	// 老版本写的 Z 时间和带纳秒的 updated，都要换成本地写法。
	n := Parse("notes/a.md", []byte("---\nid: abc\ncreated: 2026-12-01T09:00:00Z\nupdated: 2026-12-01T09:00:00Z\n---\n正文\n"), mod)
	n.Updated = time.Date(2026, 12, 19, 12, 31, 40, 52286100, time.UTC)

	out, err := Render(n)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"created: 2026-12-01T17:00:00+08:00\n", "updated: 2026-12-19T20:31:40+08:00\n"} {
		if !strings.Contains(string(out), want) {
			t.Errorf("Render() must write %q:\n%s", want, out)
		}
	}
	again := Parse("notes/a.md", out, mod)
	if !again.Created.Equal(n.Created) || !again.Updated.Equal(n.Updated.Truncate(time.Second)) {
		t.Errorf("created/updated = %v/%v, want the same moments", again.Created, again.Updated)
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
	if again.ID != n.ID || again.Body != src+"补一句\n" {
		t.Errorf("id/body = %q/%q", again.ID, again.Body)
	}
}

func TestParseFallsBackToModTime(t *testing.T) {
	got := Parse("notes/旧.md", []byte("正文"), mod)
	if !got.Created.Equal(mod) || !got.Updated.Equal(mod) {
		t.Errorf("created/updated = %v/%v, want the file mtime %v", got.Created, got.Updated, mod)
	}

	full := Parse("notes/新.md", []byte("---\ncreated: 2026-12-01T09:00:00Z\n---\n"), mod)
	want := time.Date(2026, 12, 1, 9, 0, 0, 0, time.UTC)
	if !full.Created.Equal(want) {
		t.Errorf("written created = %v, want it kept over mtime", full.Created)
	}
	if !full.Updated.Equal(want) {
		t.Errorf("missing updated = %v, want it to follow created", full.Updated)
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

func TestNewIDIsTwelveBase32Chars(t *testing.T) {
	const base32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"
	first, second := NewID(), NewID()
	if len(first) != 12 {
		t.Errorf("len(NewID()) = %d, want 12: %q", len(first), first)
	}
	if first == second {
		t.Errorf("two calls returned the same id %q", first)
	}
	for _, c := range first + second {
		if !strings.ContainsRune(base32, c) {
			t.Errorf("%q is not a base32 letter", c)
		}
	}
}
