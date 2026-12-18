package service

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	json "encoding/json/v2"

	"tangzhi/internal/boot"
	"tangzhi/internal/library"
	"tangzhi/internal/logx"
	"tangzhi/internal/note"
	"tangzhi/internal/tags"
)

func TestListWithoutRootIsEmpty(t *testing.T) {
	s := New(t.TempDir())
	res := s.List()
	if !res.OK {
		t.Fatalf("List() = %+v, want ok", res)
	}
	notes, isNotes := res.Data.(ListData)
	if !isNotes || len(notes.Notes) != 0 || notes.Gen != 0 {
		t.Fatalf("data = %T %v, want an empty notes list at gen 0", res.Data, res.Data)
	}
}

func writeNote(t *testing.T, root, rel, content string) {
	t.Helper()
	p := filepath.Join(root, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte(content), 0o666); err != nil {
		t.Fatal(err)
	}
}

func TestListReadsWhatIsOnDisk(t *testing.T) {
	appData, root := t.TempDir(), t.TempDir()
	t.Cleanup(func() { logx.Flush(time.Second) })
	if _, err := boot.Use(appData, root); err != nil {
		t.Fatal(err)
	}
	writeNote(t, root, "notes/三月.md", "---\nid: 7f3a2c\ntags: [日记, 家里]\n---\n\n正文一\n")
	writeNote(t, root, "随手记.md", "想到就写。\n")
	writeNote(t, root, "notes/坏掉.md", "---\nid: [unclosed\n---\n正文三\n")
	writeNote(t, root, "covers/别列.md", "x")

	s := New(appData)
	Start(s)
	t.Cleanup(func() { Stop(s) })
	res := s.List()
	if !res.OK {
		t.Fatalf("List() = %+v", res)
	}
	notes, _ := res.Data.(ListData)
	byPath := map[string]note.Note{}
	for _, n := range notes.Notes {
		byPath[n.Path] = n
	}
	if len(byPath) != 3 {
		t.Fatalf("listed %d notes, want 3: %v", len(byPath), byPath)
	}

	march, ok := byPath["notes/三月.md"]
	if !ok || march.ID != "7f3a2c" || march.Title != "三月" || march.Body != "\n正文一\n" {
		t.Errorf("三月 = %+v", march)
	}
	if len(march.Tags) != 2 {
		t.Errorf("三月 tags = %v", march.Tags)
	}

	loose, ok := byPath["随手记.md"]
	if !ok || loose.ID == "" || loose.Body != "想到就写。\n" || loose.Tags == nil {
		t.Errorf("随手记 = %+v", loose)
	}

	broken, ok := byPath["notes/坏掉.md"]
	if !ok || !strings.Contains(broken.Body, "[unclosed") || broken.ID == "" {
		t.Errorf("坏掉 = %+v, want it kept with its text", broken)
	}
}

func TestListShapeOnTheWire(t *testing.T) {
	appData, root := t.TempDir(), t.TempDir()
	t.Cleanup(func() { logx.Flush(time.Second) })
	if _, err := boot.Use(appData, root); err != nil {
		t.Fatal(err)
	}
	writeNote(t, root, "notes/待办.md", "---\nid: abc\ncreated: 2026-12-01T09:00:00Z\n---\n买牛奶\n")
	mod := time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)
	setMTime(t, filepath.Join(root, "notes", "待办.md"), mod)

	s := New(appData)
	Start(s)
	t.Cleanup(func() { Stop(s) })
	b, err := json.Marshal(s.List(), wire)
	if err != nil {
		t.Fatal(err)
	}
	gen := genOf(s)
	want := `{"ok":true,"data":{"gen":` + strconv.FormatUint(gen, 10) + `,"notes":[{"id":"abc","tags":[],"created":"2026-12-01T09:00:00Z","updated":"2026-12-01T09:00:00Z","title":"待办","path":"notes/待办.md","body":"买牛奶\n","mtime":` + strconv.FormatInt(mod.UnixMilli(), 10) + `}]}}`
	if string(b) != want {
		t.Errorf("wire =\n%s\nwant\n%s", b, want)
	}
}

func mustCreate(t *testing.T, s *Service, in MetaInput) note.Note {
	t.Helper()
	res := s.Create(withGen(s, in))
	if !res.OK {
		t.Fatalf("Create() = %+v", res)
	}
	n, isNote := res.Data.(note.Note)
	if !isNote {
		t.Fatalf("data = %T, want note.Note", res.Data)
	}
	return n
}

func mustDuplicate(t *testing.T, s *Service, n note.Note) note.Note {
	t.Helper()
	res := s.Duplicate(refOf(s, n))
	if !res.OK {
		t.Fatalf("Duplicate() = %+v", res)
	}
	dup, isNote := res.Data.(note.Note)
	if !isNote {
		t.Fatalf("data = %T, want note.Note", res.Data)
	}
	return dup
}

// noteFiles 列出库里的 md，用来断言失败的请求没有产生新文件。
func noteFiles(t *testing.T, root string) []string {
	t.Helper()
	rels, err := library.Scan(root)
	if err != nil {
		t.Fatal(err)
	}
	return rels
}

// stubTrash 把回收站换成 fn，返回它收到过的绝对路径；t.Cleanup 时还原。
func stubTrash(t *testing.T, fn func(path string) (string, error)) *[]string {
	t.Helper()
	var got []string
	old := trashItem
	trashItem = func(p string) (string, error) {
		got = append(got, p)
		return fn(p)
	}
	t.Cleanup(func() { trashItem = old })
	return &got
}

// moveTrash 把文件真实移入临时回收目录并返回回收后的路径，供回收后复核与回滚测试使用。
func moveTrash(t *testing.T) func(string) (string, error) {
	t.Helper()
	dir := t.TempDir()
	return func(p string) (string, error) {
		dst := filepath.Join(dir, filepath.Base(p))
		if err := os.Rename(p, dst); err != nil {
			return "", err
		}
		return dst, nil
	}
}

func TestCreateWritesANote(t *testing.T) {
	root := t.TempDir()
	s := startWith(t, root)
	title := "四月的信"
	tags := []string{"日记", "春"}

	n := mustCreate(t, s, MetaInput{ID: "ignored", Title: &title, Tags: &tags})

	if n.ID == "" || n.ID == "ignored" {
		t.Errorf("id = %q, want a fresh id", n.ID)
	}
	if n.Title != title || n.Path != "四月的信.md" {
		t.Errorf("title/path = %q/%q", n.Title, n.Path)
	}
	if n.Body != "" || n.Cover != "" {
		t.Errorf("body/cover = %q/%q, want them empty", n.Body, n.Cover)
	}
	if !slices.Equal(n.Tags, tags) {
		t.Errorf("tags = %v, want %v", n.Tags, tags)
	}
	if !n.Created.Equal(savedAt) || !n.Updated.Equal(savedAt) {
		t.Errorf("created/updated = %v/%v, want %v", n.Created, n.Updated, savedAt)
	}
	if n.MTime == 0 {
		t.Error("mtime = 0, want the time of the file it wrote")
	}

	path := filepath.Join(root, "四月的信.md")
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if n.MTime != info.ModTime().UnixMilli() {
		t.Errorf("returned mtime = %d, on disk %d", n.MTime, info.ModTime().UnixMilli())
	}
	disk := note.Parse(n.Path, []byte(readFile(t, path)), info.ModTime())
	if disk.ID != n.ID || disk.Body != "" || disk.Cover != "" || !slices.Equal(disk.Tags, tags) {
		t.Errorf("on disk = %+v", disk)
	}
	if !disk.Created.Equal(savedAt) || !disk.Updated.Equal(savedAt) {
		t.Errorf("on disk created/updated = %v/%v", disk.Created, disk.Updated)
	}
}

func TestCreateTreatsMissingAndEmptyTagsAsAnEmptyList(t *testing.T) {
	s := startWith(t, t.TempDir())
	firstTitle, secondTitle := "没给标签", "给了空数组"
	empty := []string{}

	first := mustCreate(t, s, MetaInput{Title: &firstTitle})
	second := mustCreate(t, s, MetaInput{Title: &secondTitle, Tags: &empty})
	for _, n := range []note.Note{first, second} {
		if n.Tags == nil || len(n.Tags) != 0 {
			t.Errorf("%s tags = %#v, want an empty list", n.Path, n.Tags)
		}
	}
}

func TestCreateCleansTags(t *testing.T) {
	root := t.TempDir()
	s := startWith(t, root)
	title := "带标签"
	tagsIn := []string{" 日记 ", "日记", "家里", "", "  "}

	n := mustCreate(t, s, MetaInput{Title: &title, Tags: &tagsIn})

	want := []string{"日记", "家里"}
	if !slices.Equal(n.Tags, want) {
		t.Errorf("tags = %v, want %v", n.Tags, want)
	}
	disk := note.Parse(n.Path, []byte(readFile(t, filepath.Join(root, filepath.FromSlash(n.Path)))), time.Time{})
	if !slices.Equal(disk.Tags, want) {
		t.Errorf("on disk tags = %v, want %v", disk.Tags, want)
	}
}

func TestCreateRejectsBadTagsWithoutWriting(t *testing.T) {
	root := t.TempDir()
	s := startWith(t, root)
	title := "带标签"
	before := noteFiles(t, root)
	long := []string{strings.Repeat("字", tags.MaxLen+1)}
	control := []string{"日\n记"}

	for name, c := range map[string]struct {
		tags   []string
		detail string
	}{
		"too long": {tags: long, detail: "24"},
		"control":  {tags: control},
	} {
		res := s.Create(withGen(s, MetaInput{Title: &title, Tags: &c.tags}))
		if res.OK || res.Code != 1004 || res.Op != "Create" || res.Detail != c.detail {
			t.Errorf("%s: Create() = %+v, want 1004 with detail %q", name, res, c.detail)
		}
	}
	if after := noteFiles(t, root); !slices.Equal(before, after) {
		t.Errorf("a rejected create wrote files: %v", after)
	}
}

func TestCreateAddsANumberWhenTheNameIsTaken(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "待办.md", "已经有这篇了\n")
	writeNote(t, root, "APRIL.md", "大小写占用\n")
	if err := os.Mkdir(filepath.Join(root, "相册.md"), 0o755); err != nil {
		t.Fatal(err)
	}
	s := startWith(t, root)
	title := "待办"

	first := mustCreate(t, s, MetaInput{Title: &title})
	second := mustCreate(t, s, MetaInput{Title: &title})
	if first.Path != "待办 (2).md" || first.Title != "待办 (2)" {
		t.Errorf("first collision = %q, want root 待办 (2).md", first.Path)
	}
	if second.Path != "待办 (3).md" {
		t.Errorf("second collision = %q, want root 待办 (3).md", second.Path)
	}
	// 大小写算同一个名字：APRIL.md 已经占了 april.md。
	april := "april"
	if got := mustCreate(t, s, MetaInput{Title: &april}); got.Path != "april (2).md" {
		t.Errorf("case-insensitive collision = %q", got.Path)
	}
	// 同名目录也是别人的东西，不能往里写。
	album := "相册"
	if got := mustCreate(t, s, MetaInput{Title: &album}); got.Path != "相册 (2).md" {
		t.Errorf("directory collision = %q", got.Path)
	}
	if got := readFile(t, filepath.Join(root, "待办.md")); got != "已经有这篇了\n" {
		t.Errorf("the existing note was overwritten: %q", got)
	}
}

func TestCreateCleansTheFileName(t *testing.T) {
	s := startWith(t, t.TempDir())
	title := "  三月:初雪?  "

	got := mustCreate(t, s, MetaInput{Title: &title})

	if got.Title != "三月-初雪-" || got.Path != "三月-初雪-.md" {
		t.Errorf("title/path = %q/%q", got.Title, got.Path)
	}
}

func TestCreateRejectsBadTitlesWithoutWriting(t *testing.T) {
	root := t.TempDir()
	s := startWith(t, root)
	before := noteFiles(t, root)
	blank := "   "
	long := strings.Repeat("字", note.MaxTitleLen+1)

	for name, c := range map[string]struct {
		in   MetaInput
		code int
	}{
		"no title": {MetaInput{}, 1002},
		"blank":    {MetaInput{Title: &blank}, 1002},
		"too long": {MetaInput{Title: &long}, 1003},
	} {
		res := s.Create(withGen(s, c.in))
		if res.OK || res.Code != c.code || res.Op != "Create" {
			t.Errorf("%s: Create() = %+v, want %d", name, res, c.code)
		}
	}
	if after := noteFiles(t, root); !slices.Equal(before, after) {
		t.Errorf("a rejected create wrote files: %v", after)
	}
}

func TestCreatePutsTheNoteInTheIndex(t *testing.T) {
	s := startWith(t, t.TempDir())
	title := "随手记"
	n := mustCreate(t, s, MetaInput{Title: &title})

	// 不先 List：返回的 mtime 就该能让 SaveBody 找到这篇。
	res := s.SaveBody(saveOf(s, n, "想到就写。\n"))
	if !res.OK {
		t.Fatalf("SaveBody() after Create() = %+v", res)
	}
	saved := res.Data.(note.Note)
	if saved.ID != n.ID || saved.Path != n.Path || saved.Body != "想到就写。\n" {
		t.Errorf("saved = %+v", saved)
	}
}

func TestCreateIgnoresALegacyNotesFile(t *testing.T) {
	root := t.TempDir()
	s := startWith(t, root)
	notesPath := filepath.Join(root, "notes")
	if err := os.WriteFile(notesPath, []byte("不是目录"), 0o666); err != nil {
		t.Fatal(err)
	}
	title := "待办"

	res := s.Create(withGen(s, MetaInput{Title: &title}))
	if !res.OK {
		t.Fatalf("Create() = %+v, want root note", res)
	}
	if got := res.Data.(note.Note).Path; got != "待办.md" {
		t.Errorf("path = %q, want 待办.md", got)
	}
	if got := readFile(t, notesPath); got != "不是目录" {
		t.Errorf("the legacy notes file was changed: %q", got)
	}
}

func TestDuplicateCopiesBodyAndTags(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "notes/三月.md", "---\n"+
		"id: 7f3a2c\n"+
		"cover: covers/7f3a2c.webp\n"+
		"created: 2026-12-01T09:00:00Z\n"+
		"updated: 2026-12-11T14:20:00Z\n"+
		"tags: [日记, 家里]\n"+
		"---\n\n正文一\n")
	s := startWith(t, root)
	src := findNote(t, listed(t, s), "notes/三月.md")
	srcPath := filepath.Join(root, "notes", "三月.md")
	srcBefore := readFile(t, srcPath)

	res := s.Duplicate(refOf(s, src))
	if !res.OK {
		t.Fatalf("Duplicate() = %+v", res)
	}
	dup := res.Data.(note.Note)
	if dup.ID == "" || dup.ID == src.ID {
		t.Errorf("id = %q, want a fresh one", dup.ID)
	}
	if dup.Path != "notes/三月 (2).md" || dup.Title != "三月 (2)" {
		t.Errorf("title/path = %q/%q", dup.Title, dup.Path)
	}
	if dup.Body != src.Body || !slices.Equal(dup.Tags, src.Tags) {
		t.Errorf("copy = %+v, want the body and tags of %+v", dup, src)
	}
	if !dup.Created.Equal(savedAt) || !dup.Updated.Equal(savedAt) {
		t.Errorf("created/updated = %v/%v, want %v", dup.Created, dup.Updated, savedAt)
	}
	// 源封面文件不在磁盘上：副本照样成功，只是不带封面。
	if dup.Cover != "" {
		t.Errorf("cover = %q, want it empty", dup.Cover)
	}

	path := filepath.Join(root, "notes", "三月 (2).md")
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if dup.MTime != info.ModTime().UnixMilli() {
		t.Errorf("returned mtime = %d, on disk %d", dup.MTime, info.ModTime().UnixMilli())
	}
	content := readFile(t, path)
	if strings.Contains(content, "cover:") {
		t.Errorf("the copy kept a cover:\n%s", content)
	}
	disk := note.Parse(dup.Path, []byte(content), info.ModTime())
	if disk.ID != dup.ID || disk.Body != src.Body || !slices.Equal(disk.Tags, src.Tags) {
		t.Errorf("on disk = %+v", disk)
	}

	if after := readFile(t, srcPath); after != srcBefore {
		t.Error("the source file was changed")
	}
	if again := note.Parse(src.Path, []byte(srcBefore), time.Time{}); again.ID != src.ID {
		t.Errorf("source id = %q, want %q", again.ID, src.ID)
	}
}

func TestDuplicateCopiesIrregularTagsWithoutCleaning(t *testing.T) {
	root := t.TempDir()
	long := strings.Repeat("字", tags.MaxLen+1)
	writeNote(t, root, "notes/三月.md", "---\n"+
		"id: 7f3a2c\n"+
		"tags:\n"+
		"  - "+long+"\n"+
		"  - 日记\n"+
		"  - 日记\n"+
		"---\n正文\n")
	s := startWith(t, root)
	src := findNote(t, listed(t, s), "notes/三月.md")
	want := []string{long, "日记", "日记"}
	if !slices.Equal(src.Tags, want) {
		t.Fatalf("source tags = %v, want %v", src.Tags, want)
	}

	dup := mustDuplicate(t, s, src)

	if !slices.Equal(dup.Tags, want) {
		t.Errorf("copy tags = %v, want the source tags untouched", dup.Tags)
	}
	disk := note.Parse(dup.Path, []byte(readFile(t, filepath.Join(root, filepath.FromSlash(dup.Path)))), time.Time{})
	if !slices.Equal(disk.Tags, want) {
		t.Errorf("on disk tags = %v, want %v", disk.Tags, want)
	}
}

func TestDuplicateOfARootNoteStaysInTheRoot(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "随手记.md", "想到就写。\n")
	s := startWith(t, root)
	src := findNote(t, listed(t, s), "随手记.md")

	dup := mustDuplicate(t, s, src)

	if dup.Path != "随手记 (2).md" || dup.Title != "随手记 (2)" {
		t.Errorf("title/path = %q/%q, want it beside the source", dup.Title, dup.Path)
	}
	if dup.Body != "想到就写。\n" {
		t.Errorf("body = %q", dup.Body)
	}
	if dup.Tags == nil || len(dup.Tags) != 0 {
		t.Errorf("tags = %#v, want an empty list", dup.Tags)
	}
}

func TestDuplicateRejectsBadTargetsWithoutWriting(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "a.md", "---\nid: dup\n---\na\n")
	writeNote(t, root, "b.md", "---\nid: dup\n---\nb\n")
	s := startWith(t, root)
	list := listed(t, s)
	a := findNote(t, list, "a.md")
	b := findNote(t, list, "b.md")
	before := noteFiles(t, root)

	unknown := NoteRefInput{ID: "没有这篇", Path: "a.md", BaseMTime: a.MTime, Gen: genOf(s)}
	if res := s.Duplicate(unknown); res.OK || res.Code != 1001 {
		t.Errorf("unknown id: Duplicate() = %+v, want 1001", res)
	}
	// (b.md, dup) 属于另一份同 ID 文件；显式路径选中它，不会自动落到 a.md。
	res := s.Duplicate(refOf(s, b))
	if !res.OK {
		t.Errorf("Duplicate(explicit duplicate path) = %+v, want ok", res)
	}
	if after := noteFiles(t, root); len(after) != len(before)+1 {
		t.Errorf("duplicate wrote files = %v, want one more note", after)
	}
	mismatch := refOf(s, a)
	mismatch.Path = "missing.md"
	if res := s.Duplicate(mismatch); res.OK || res.Code != 1001 {
		t.Errorf("path not indexed: Duplicate() = %+v, want 1001", res)
	}
}

func TestDuplicateRefusesAReplacedFile(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "notes/三月.md", "---\nid: abc\n---\n正文\n")
	s := startWith(t, root)
	n := findNote(t, listed(t, s), "notes/三月.md")
	ref := refOf(s, n)
	writeNote(t, root, "notes/三月.md", "---\nid: other\n---\n别人的正文\n")
	before := noteFiles(t, root)

	res := s.Duplicate(ref)

	if res.OK || res.Code != 2004 || res.Op != "Duplicate" {
		t.Errorf("Duplicate() = %+v, want 2004", res)
	}
	if after := noteFiles(t, root); !slices.Equal(before, after) {
		t.Errorf("a refused duplicate wrote files: %v", after)
	}
}

func TestDeleteMovesTheFileToTheTrash(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "notes/三月.md", "---\nid: 7f3a2c\n---\n正文\n")
	s := startWith(t, root)
	n := findNote(t, listed(t, s), "notes/三月.md")
	path := filepath.Join(root, "notes", "三月.md")
	got := stubTrash(t, moveTrash(t))

	res := s.Delete(refOf(s, n))

	if !res.OK || res.Data != nil {
		t.Fatalf("Delete() = %+v, want ok with no data", res)
	}
	b, err := json.Marshal(res, wire)
	if err != nil {
		t.Fatal(err)
	}
	if string(b) != `{"ok":true}` {
		t.Errorf("wire = %s, want {\"ok\":true}", b)
	}
	if len(*got) != 1 || (*got)[0] != path {
		t.Errorf("trash received %v, want %s", *got, path)
	}
	if _, err := os.Stat(path); !errors.Is(err, fs.ErrNotExist) {
		t.Errorf("the file is still there: %v", err)
	}
	if again := s.Delete(refOf(s, n)); again.OK || again.Code != 1001 {
		t.Errorf("second Delete() = %+v, want 1001", again)
	}
	// 索引里也不能再有它：SaveBody 会先查索引。
	if saved := s.SaveBody(saveOf(s, n, "x")); saved.OK || saved.Code != 1001 {
		t.Errorf("SaveBody() after Delete() = %+v, want 1001", saved)
	}
}

func TestDeleteKeepsTheNoteWhenTheTrashFails(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "notes/三月.md", "---\nid: 7f3a2c\n---\n正文\n")
	s := startWith(t, root)
	n := findNote(t, listed(t, s), "notes/三月.md")
	path := filepath.Join(root, "notes", "三月.md")
	stubTrash(t, func(string) (string, error) { return "", errors.New("no recycle bin") })

	res := s.Delete(refOf(s, n))

	if res.OK || res.Code != 5002 || res.Op != "Delete" {
		t.Fatalf("Delete() = %+v, want 5002", res)
	}
	if _, err := os.Stat(path); err != nil {
		t.Errorf("the file is gone after a failed trash: %v", err)
	}
	if got := findNote(t, listed(t, s), "notes/三月.md"); got.ID != n.ID {
		t.Errorf("listed note = %+v, want the kept one", got)
	}
	// 索引还在：拿删除前返回的 mtime 仍然存得进去。
	if saved := s.SaveBody(saveOf(s, n, "还在\n")); !saved.OK {
		t.Errorf("SaveBody() after a failed Delete() = %+v", saved)
	}
}

func TestDeleteRefusesAReplacedFile(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "notes/三月.md", "---\nid: abc\n---\n正文\n")
	s := startWith(t, root)
	n := findNote(t, listed(t, s), "notes/三月.md")
	ref := refOf(s, n)
	writeNote(t, root, "notes/三月.md", "---\nid: other\n---\n别人的正文\n")
	path := filepath.Join(root, "notes", "三月.md")
	called := stubTrash(t, func(string) (string, error) {
		return "", errors.New("unexpected")
	})

	res := s.Delete(ref)

	if res.OK || res.Code != 2004 || res.Op != "Delete" {
		t.Errorf("Delete() = %+v, want 2004", res)
	}
	if len(*called) != 0 {
		t.Errorf("trash was called with %v", *called)
	}
	if _, err := os.Stat(path); err != nil {
		t.Errorf("the replaced file was moved: %v", err)
	}
}

func TestDeleteRejectsBadTargets(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "a.md", "---\nid: dup\n---\na\n")
	writeNote(t, root, "b.md", "---\nid: dup\n---\nb\n")
	s := startWith(t, root)
	list := listed(t, s)
	a := findNote(t, list, "a.md")
	called := stubTrash(t, func(string) (string, error) {
		return "", errors.New("unexpected")
	})

	unknown := NoteRefInput{ID: "没有这篇", Path: "a.md", BaseMTime: a.MTime, Gen: genOf(s)}
	if res := s.Delete(unknown); res.OK || res.Code != 1001 {
		t.Errorf("unknown id: Delete() = %+v, want 1001", res)
	}
	mismatch := refOf(s, a)
	mismatch.Path = "missing.md"
	if res := s.Delete(mismatch); res.OK || res.Code != 1001 {
		t.Errorf("path not indexed: Delete() = %+v, want 1001", res)
	}
	if len(*called) != 0 {
		t.Errorf("trash was called with %v", *called)
	}
	for _, rel := range []string{"a.md", "b.md"} {
		if _, err := os.Stat(filepath.Join(root, rel)); err != nil {
			t.Errorf("%s is gone: %v", rel, err)
		}
	}
}

func TestNoteMenuHasFourChineseActions(t *testing.T) {
	var action string
	var shown string
	old := showInFolder
	showInFolder = func(p string) { shown = p }
	t.Cleanup(func() { showInFolder = old })

	full := `D:\库\notes\三月.md`
	items := noteMenu(func() { shown = full }, &action).Items()

	labels := []string{"编辑", "复制一份", "删除", "在文件夹中显示"}
	if len(items) != len(labels) {
		t.Fatalf("menu has %d items, want %d", len(items), len(labels))
	}
	for i, label := range labels {
		if items[i].Label != label {
			t.Errorf("item %d = %q, want %q", i, items[i].Label, label)
		}
	}
	for i, want := range []string{"edit", "duplicate", "delete"} {
		action = ""
		items[i].Click(items[i], nil)
		if action != want {
			t.Errorf("choosing %q set action %q, want %q", labels[i], action, want)
		}
	}

	action = ""
	items[3].Click(items[3], nil)
	if shown != full {
		t.Errorf("show in folder got %q, want %q", shown, full)
	}
	if action != "" {
		t.Errorf("show in folder set action %q, want no page action", action)
	}
}

func TestLibraryRequestsWithoutARootAreUnavailable(t *testing.T) {
	s := New(t.TempDir())
	title := "待办"

	for op, res := range map[string]Result{
		"Create":    s.Create(MetaInput{Title: &title, Gen: 1}),
		"Duplicate": s.Duplicate(NoteRefInput{ID: "x", Path: "x.md", BaseMTime: 1, Gen: 1}),
		"Delete":    s.Delete(NoteRefInput{ID: "x", Path: "x.md", BaseMTime: 1, Gen: 1}),
	} {
		if res.OK || res.Code != 2003 || res.Op != op {
			t.Errorf("%s = %+v, want 2003", op, res)
		}
	}
}
