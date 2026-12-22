package service

import (
	"encoding/json/jsontext"
	json "encoding/json/v2"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"tangzhi/internal/boot"
	"tangzhi/internal/library"
	"tangzhi/internal/logx"
	"tangzhi/internal/note"
	"tangzhi/internal/tags"
)

var savedAt = time.Date(2026, 12, 12, 12, 0, 0, 0, time.UTC)

func readFile(t *testing.T, path string) string {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

// startWith 把一个现成的文件夹当成库根启动；savedAt 固定下来，线路上的 updated 才可断言。
func startWith(t *testing.T, root string) *Service {
	t.Helper()
	appData := t.TempDir()
	t.Cleanup(func() { logx.Flush(time.Second) })
	if _, err := boot.Use(appData, root); err != nil {
		t.Fatal(err)
	}
	s := New(appData)
	s.now = func() time.Time { return savedAt }
	// 单测自己调 pollWatch 验证外部改动；后台轮询拉长，别和用例抢着跑。
	s.watchInterval = time.Hour
	Start(s)
	t.Cleanup(func() { Stop(s) })
	return s
}

func setMTime(t *testing.T, path string, at time.Time) {
	t.Helper()
	if err := os.Chtimes(path, at, at); err != nil {
		t.Fatal(err)
	}
}

func listed(t *testing.T, s *Service) []note.Note {
	t.Helper()
	res := s.List()
	if !res.OK {
		t.Fatalf("List() = %+v", res)
	}
	data, isData := res.Data.(ListData)
	if !isData {
		t.Fatalf("data = %T, want ListData", res.Data)
	}
	return data.Notes
}

func findNote(t *testing.T, notes []note.Note, path string) note.Note {
	t.Helper()
	for _, n := range notes {
		if n.Path == path {
			return n
		}
	}
	t.Fatalf("%s is not in the list: %v", path, notes)
	return note.Note{}
}

// setupSave 建一篇带完整 frontmatter 的笔记，mtime 固定在 2020 年，保存后一定变。
func setupSave(t *testing.T) (*Service, string, note.Note) {
	t.Helper()
	root := t.TempDir()
	writeNote(t, root, "notes/三月.md", "---\n"+
		"id: 7f3a2c\n"+
		"cover: covers/7f3a2c.webp\n"+
		"created: 2026-12-01T09:00:00Z\n"+
		"updated: 2026-12-11T14:20:00Z\n"+
		"tags: [日记, 家里]\n"+
		"obsidian: true\n"+
		"---\n\n旧正文\n")
	path := filepath.Join(root, "notes", "三月.md")
	setMTime(t, path, time.Date(2020, 1, 1, 0, 0, 0, 0, time.UTC))

	s := startWith(t, root)
	return s, root, findNote(t, listed(t, s), "notes/三月.md")
}

func TestSaveBodyWritesAndReturnsTheNote(t *testing.T) {
	s, root, n := setupSave(t)
	res := s.SaveBody(SaveInput{ID: n.ID, Path: n.Path, Gen: genOf(s), Body: "\n新正文\n", BaseMTime: n.MTime})
	if !res.OK {
		t.Fatalf("SaveBody() = %+v", res)
	}
	saved, isNote := res.Data.(note.Note)
	if !isNote {
		t.Fatalf("data = %T, want note.Note", res.Data)
	}
	if saved.Body != "\n新正文\n" || saved.ID != "7f3a2c" || saved.Path != "notes/三月.md" {
		t.Errorf("saved = %+v", saved)
	}
	if saved.Cover != "covers/7f3a2c.webp" || !slices.Equal(saved.Tags, []string{"日记", "家里"}) {
		t.Errorf("frontmatter was lost: %+v", saved)
	}
	if !saved.Updated.Equal(savedAt) {
		t.Errorf("updated = %v, want %v", saved.Updated, savedAt)
	}

	path := filepath.Join(root, "notes", "三月.md")
	disk, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if saved.MTime != disk.ModTime().UnixMilli() {
		t.Errorf("returned mtime = %d, on disk %d", saved.MTime, disk.ModTime().UnixMilli())
	}
	if saved.MTime == n.MTime {
		t.Error("the save did not move the mtime")
	}

	content := readFile(t, path)
	again := note.Parse("notes/三月.md", []byte(content), disk.ModTime())
	if again.Body != "\n新正文\n" || again.ID != "7f3a2c" {
		t.Errorf("on disk = %+v", again)
	}
	if again.Cover != "covers/7f3a2c.webp" || !slices.Equal(again.Tags, []string{"日记", "家里"}) {
		t.Errorf("on disk lost the frontmatter: %+v", again)
	}
	if want := time.Date(2026, 12, 1, 9, 0, 0, 0, time.UTC); !again.Created.Equal(want) {
		t.Errorf("created = %v, want it kept", again.Created)
	}
	if !strings.Contains(content, "obsidian: true") {
		t.Errorf("another tool's key was dropped:\n%s", content)
	}
}

// 保存后落盘的时间按这台机器的时区写、带偏移量；时钟带来的纳秒不写进文件。
func TestSaveBodyWritesLocalTimeWithoutFractions(t *testing.T) {
	s, root, n := setupSave(t)
	s.now = func() time.Time { return savedAt.Add(52286100) }
	if res := s.SaveBody(SaveInput{ID: n.ID, Path: n.Path, Gen: genOf(s), Body: "\n新正文\n", BaseMTime: n.MTime}); !res.OK {
		t.Fatalf("SaveBody() = %+v", res)
	}
	want := "updated: " + savedAt.In(time.Local).Format("2006-01-02T15:04:05-07:00") + "\n"
	if content := readFile(t, filepath.Join(root, "notes", "三月.md")); !strings.Contains(content, want) {
		t.Errorf("on disk must contain %q:\n%s", want, content)
	}
}

// 自动保存要连着存十几次：上次返回的 mtime 必须正好是下一次的 baseMtime。
func TestSaveBodyAcceptsTheMTimeItReturned(t *testing.T) {
	s, _, n := setupSave(t)
	first := s.SaveBody(SaveInput{ID: n.ID, Path: n.Path, Gen: genOf(s), Body: "\n第一版\n", BaseMTime: n.MTime})
	if !first.OK {
		t.Fatalf("first SaveBody() = %+v", first)
	}
	saved := first.Data.(note.Note)

	second := s.SaveBody(SaveInput{ID: n.ID, Path: n.Path, Gen: genOf(s), Body: "\n第二版\n", BaseMTime: saved.MTime})
	if !second.OK {
		t.Errorf("second SaveBody() = %+v, want ok with the returned mtime", second)
	}
}

func TestSaveBodyRefusesAnExternalChange(t *testing.T) {
	s, root, n := setupSave(t)
	path := filepath.Join(root, "notes", "三月.md")
	before := readFile(t, path)

	res := s.SaveBody(SaveInput{ID: n.ID, Path: n.Path, Gen: genOf(s), Body: "\n不该写\n", BaseMTime: n.MTime - 1000})
	if res.OK || res.Code != 2004 || res.Op != "SaveBody" {
		t.Errorf("SaveBody() = %+v, want 2004 ExternallyChanged", res)
	}
	if after := readFile(t, path); after != before {
		t.Error("the file was written even though it had changed")
	}
}

func TestSaveBodyRefusesAReplacedFile(t *testing.T) {
	s, root, n := setupSave(t)
	path := filepath.Join(root, "notes", "三月.md")
	// 另一个程序把文件整个换成另一篇，还保留了 mtime；只比 mtime 会漏过去。
	writeNote(t, root, "notes/三月.md", "---\nid: another\n---\n别人的正文\n")
	setMTime(t, path, time.Date(2020, 1, 1, 0, 0, 0, 0, time.UTC))
	before := readFile(t, path)

	res := s.SaveBody(SaveInput{ID: n.ID, Path: n.Path, Gen: genOf(s), Body: "\n不该写\n", BaseMTime: n.MTime})
	if res.OK || res.Code != 2004 {
		t.Errorf("SaveBody() = %+v, want 2004 ExternallyChanged", res)
	}
	if after := readFile(t, path); after != before {
		t.Error("the replaced file was overwritten")
	}
}

func TestSaveBodyRejectsAnUnknownID(t *testing.T) {
	s, _, _ := setupSave(t)
	res := s.SaveBody(SaveInput{ID: "nope", Path: "nope.md", Body: "x", BaseMTime: 1, Gen: genOf(s)})
	if res.OK || res.Code != 1001 {
		t.Errorf("SaveBody() = %+v, want 1001 NoteNotFound", res)
	}
}

func TestSaveBodyRefusesAnIndexFromAnotherRoot(t *testing.T) {
	s, _, n := setupSave(t)
	s.setRoot(t.TempDir())

	res := s.SaveBody(SaveInput{ID: n.ID, Path: n.Path, Gen: genOf(s), Body: "x", BaseMTime: n.MTime})
	if res.OK || res.Code != 1001 {
		t.Errorf("SaveBody() = %+v, want 1001 after the root changed", res)
	}
}

func TestSaveBodyOfADeletedFileIsNotFound(t *testing.T) {
	s, root, n := setupSave(t)
	path := filepath.Join(root, "notes", "三月.md")
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}

	res := s.SaveBody(SaveInput{ID: n.ID, Path: n.Path, Gen: genOf(s), Body: "x", BaseMTime: n.MTime})
	if res.OK || res.Code != 1001 {
		t.Errorf("SaveBody() = %+v, want 1001", res)
	}
	if _, err := os.Stat(path); !errors.Is(err, fs.ErrNotExist) {
		t.Error("the save recreated a file that had been deleted")
	}
}

func TestSaveBodyWithoutRootIsNotFound(t *testing.T) {
	s := New(t.TempDir())
	res := s.SaveBody(SaveInput{ID: "x", Path: "x.md", Body: "x", BaseMTime: 1, Gen: 1})
	if res.OK || res.Code != 1001 {
		t.Errorf("SaveBody() = %+v, want 1001 NoteNotFound", res)
	}
}

func TestSaveBodyTargetsOneOfDuplicateIDsByPath(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "a.md", "---\nid: dup\n---\na\n")
	writeNote(t, root, "b.md", "---\nid: dup\n---\nb\n")
	s := startWith(t, root)
	list := listed(t, s)
	a := findNote(t, list, "a.md")
	beforeB := readFile(t, filepath.Join(root, "b.md"))

	res := s.SaveBody(saveOf(s, a, "overwritten\n"))
	if !res.OK {
		t.Fatalf("SaveBody() on an explicit duplicate path = %+v", res)
	}
	if got := findNote(t, listed(t, s), "a.md"); got.Body != "overwritten\n" {
		t.Errorf("a.md = %+v, want the saved body", got)
	}
	if got := readFile(t, filepath.Join(root, "b.md")); got != beforeB {
		t.Errorf("b.md was changed: %q", got)
	}
	wrongPath := saveOf(s, a, "x")
	wrongPath.Path = "missing.md"
	wrongID := saveOf(s, a, "x")
	wrongID.ID = "other"
	for name, in := range map[string]SaveInput{"wrong path": wrongPath, "wrong id": wrongID} {
		if res := s.SaveBody(in); res.OK || res.Code != 1001 {
			t.Errorf("%s: SaveBody() = %+v, want 1001", name, res)
		}
	}
}

func TestSaveBodyWritesFrontmatterToAPlainFile(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "notes/随手记.md", "想到就写。\n")
	path := filepath.Join(root, "notes", "随手记.md")
	fixed := time.Date(2020, 1, 1, 0, 0, 0, 0, time.UTC)
	setMTime(t, path, fixed)

	s := startWith(t, root)
	n := findNote(t, listed(t, s), "notes/随手记.md")
	res := s.SaveBody(SaveInput{ID: n.ID, Path: n.Path, Gen: genOf(s), Body: "改过了。\n", BaseMTime: n.MTime})
	if !res.OK {
		t.Fatalf("SaveBody() = %+v", res)
	}
	saved := res.Data.(note.Note)
	if saved.ID != n.ID {
		t.Errorf("id = %q, want the derived %q", saved.ID, n.ID)
	}

	again := note.Parse("notes/随手记.md", []byte(readFile(t, path)), fixed)
	if again.ID != n.ID || again.Body != "改过了。\n" {
		t.Errorf("on disk = %+v", again)
	}
	if !again.Created.Equal(fixed) {
		t.Errorf("created = %v, want the old mtime %v", again.Created, fixed)
	}
	if !again.Updated.Equal(savedAt) {
		t.Errorf("updated = %v, want %v", again.Updated, savedAt)
	}
}

func TestSaveBodyShapeOnTheWire(t *testing.T) {
	s, _, n := setupSave(t)
	b, err := json.Marshal(s.SaveBody(SaveInput{ID: n.ID, Path: n.Path, Gen: genOf(s), Body: "\n新正文\n", BaseMTime: n.MTime}), jsontext.EscapeForJS(true))
	if err != nil {
		t.Fatal(err)
	}
	got := string(b)
	want := `{"ok":true,"data":{"id":"7f3a2c","cover":"covers/7f3a2c.webp","tags":["日记","家里"],"created":"2026-12-01T09:00:00Z","updated":"2026-12-12T12:00:00Z","title":"三月","path":"notes/三月.md","body":"\n新正文\n","mtime":`
	if !strings.HasPrefix(got, want) || !strings.HasSuffix(got, "}}") {
		t.Errorf("wire =\n%s\nwant prefix\n%s", got, want)
	}
}

func mustUpdateMeta(t *testing.T, s *Service, in MetaInput) note.Note {
	t.Helper()
	res := s.UpdateMeta(in)
	if !res.OK {
		t.Fatalf("UpdateMeta() = %+v", res)
	}
	n, isNote := res.Data.(note.Note)
	if !isNote {
		t.Fatalf("data = %T, want note.Note", res.Data)
	}
	return n
}

func assertDirsEmpty(t *testing.T, root string, dirs ...string) {
	t.Helper()
	for _, d := range dirs {
		if ents, _ := os.ReadDir(filepath.Join(root, d)); len(ents) != 0 {
			t.Errorf("%s is not empty: %v", d, ents)
		}
	}
}

func TestUpdateMetaRewritesTagsOnly(t *testing.T) {
	s, root, n := setupSave(t)
	tags := []string{"新标签"}

	got := mustUpdateMeta(t, s, MetaInput{ID: n.ID, Path: n.Path, BaseMTime: n.MTime, Gen: genOf(s), Tags: &tags})

	if !slices.Equal(got.Tags, tags) {
		t.Errorf("tags = %v", got.Tags)
	}
	if got.Path != "notes/三月.md" || got.Title != "三月" || got.ID != n.ID {
		t.Errorf("path/title/id = %q/%q/%q", got.Path, got.Title, got.ID)
	}
	if got.Body != "\n旧正文\n" || got.Cover != "covers/7f3a2c.webp" {
		t.Errorf("body/cover = %q/%q", got.Body, got.Cover)
	}
	if !got.Created.Equal(n.Created) || !got.Updated.Equal(savedAt) {
		t.Errorf("created/updated = %v/%v", got.Created, got.Updated)
	}

	path := filepath.Join(root, "notes", "三月.md")
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if got.MTime != info.ModTime().UnixMilli() {
		t.Errorf("returned mtime = %d, on disk %d", got.MTime, info.ModTime().UnixMilli())
	}
	content := readFile(t, path)
	again := note.Parse("notes/三月.md", []byte(content), info.ModTime())
	if !slices.Equal(again.Tags, tags) || again.Body != "\n旧正文\n" || again.Cover != "covers/7f3a2c.webp" {
		t.Errorf("on disk = %+v", again)
	}
	// 别的工具写的键不能被一次改标签丢掉。
	if !strings.Contains(content, "obsidian: true") {
		t.Errorf("another tool's key was dropped:\n%s", content)
	}
	if !slices.Equal(findNote(t, listed(t, s), "notes/三月.md").Tags, tags) {
		t.Error("List does not see the new tags")
	}
	assertDirsEmpty(t, root, library.StagedDir, library.JournalDir)
}

func TestUpdateMetaClearsTagsWithAnEmptyList(t *testing.T) {
	s, root, n := setupSave(t)
	empty := []string{}

	got := mustUpdateMeta(t, s, MetaInput{ID: n.ID, Path: n.Path, BaseMTime: n.MTime, Gen: genOf(s), Tags: &empty})

	if got.Tags == nil || len(got.Tags) != 0 {
		t.Errorf("tags = %v, want an empty slice so the wire carries []", got.Tags)
	}
	path := filepath.Join(root, "notes", "三月.md")
	content := readFile(t, path)
	if strings.Contains(content, "tags:") {
		t.Errorf("tags are still on disk:\n%s", content)
	}
	again := note.Parse("notes/三月.md", []byte(content), time.Time{})
	if again.Tags == nil || len(again.Tags) != 0 {
		t.Errorf("parsed tags = %v", again.Tags)
	}
	if got := findNote(t, listed(t, s), "notes/三月.md"); len(got.Tags) != 0 {
		t.Errorf("listed tags = %v", got.Tags)
	}
}

func TestUpdateMetaCleansTags(t *testing.T) {
	s, root, n := setupSave(t)
	tagsIn := []string{" 新标签 ", "新标签", "家里", "", "  "}

	got := mustUpdateMeta(t, s, MetaInput{ID: n.ID, Path: n.Path, BaseMTime: n.MTime, Gen: genOf(s), Tags: &tagsIn})

	want := []string{"新标签", "家里"}
	if !slices.Equal(got.Tags, want) {
		t.Errorf("tags = %v, want %v", got.Tags, want)
	}
	info, err := os.Stat(filepath.Join(root, "notes", "三月.md"))
	if err != nil {
		t.Fatal(err)
	}
	disk := note.Parse("notes/三月.md", []byte(readFile(t, filepath.Join(root, "notes", "三月.md"))), info.ModTime())
	if !slices.Equal(disk.Tags, want) {
		t.Errorf("on disk tags = %v, want %v", disk.Tags, want)
	}
}

func TestUpdateMetaRejectsBadTagsWithoutWriting(t *testing.T) {
	s, root, n := setupSave(t)
	path := filepath.Join(root, "notes", "三月.md")
	before := readFile(t, path)
	long := []string{strings.Repeat("字", tags.MaxLen+1)}
	control := []string{"日\n记"}

	for name, c := range map[string]struct {
		tags   []string
		detail string
	}{
		"too long": {tags: long, detail: "24"},
		"control":  {tags: control},
	} {
		res := s.UpdateMeta(MetaInput{ID: n.ID, Path: n.Path, BaseMTime: n.MTime, Gen: genOf(s), Tags: &c.tags})
		if res.OK || res.Code != 1004 || res.Op != "UpdateMeta" || res.Detail != c.detail {
			t.Errorf("%s: UpdateMeta() = %+v, want 1004 with detail %q", name, res, c.detail)
		}
	}
	if after := readFile(t, path); after != before {
		t.Error("a rejected tag update wrote the file")
	}
}

func TestUpdateMetaClearsTagsWithWhitespaceOnly(t *testing.T) {
	s, root, n := setupSave(t)
	blank := []string{"  "}

	got := mustUpdateMeta(t, s, MetaInput{ID: n.ID, Path: n.Path, BaseMTime: n.MTime, Gen: genOf(s), Tags: &blank})

	if got.Tags == nil || len(got.Tags) != 0 {
		t.Errorf("tags = %v, want an empty slice so the wire carries []", got.Tags)
	}
	path := filepath.Join(root, "notes", "三月.md")
	content := readFile(t, path)
	if strings.Contains(content, "tags:") {
		t.Errorf("tags are still on disk:\n%s", content)
	}
	again := note.Parse("notes/三月.md", []byte(content), time.Time{})
	if again.Tags == nil || len(again.Tags) != 0 {
		t.Errorf("parsed tags = %v", again.Tags)
	}
}

func TestUpdateMetaDoesNotWriteWhenOnlyWhitespaceChanged(t *testing.T) {
	s, root, n := setupSave(t)
	path := filepath.Join(root, "notes", "三月.md")
	before := readFile(t, path)
	tagsIn := []string{" 日记 ", " 家里 ", "日记"}

	got := mustUpdateMeta(t, s, MetaInput{ID: n.ID, Path: n.Path, BaseMTime: n.MTime, Gen: genOf(s), Tags: &tagsIn})

	if !slices.Equal(got.Tags, []string{"日记", "家里"}) {
		t.Errorf("tags = %v, want the cleaned disk tags", got.Tags)
	}
	if got.MTime != n.MTime || !got.Updated.Equal(n.Updated) {
		t.Errorf("mtime/updated = %d/%v, want them unchanged", got.MTime, got.Updated)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if info.ModTime().UnixMilli() != n.MTime {
		t.Error("the file was rewritten even though the cleaned tags were the same")
	}
	if after := readFile(t, path); after != before {
		t.Error("the file content changed")
	}
	assertDirsEmpty(t, root, library.StagedDir, library.JournalDir)
}

func TestUpdateMetaRenamesTheFileAndKeepsTheNote(t *testing.T) {
	s, root, n := setupSave(t)
	title := "四月"

	got := mustUpdateMeta(t, s, MetaInput{ID: n.ID, Path: n.Path, BaseMTime: n.MTime, Gen: genOf(s), Title: &title})

	if got.Path != "notes/四月.md" || got.Title != "四月" {
		t.Errorf("path/title = %q/%q", got.Path, got.Title)
	}
	if got.ID != n.ID || got.Body != "\n旧正文\n" {
		t.Errorf("id/body = %q/%q", got.ID, got.Body)
	}
	if got.Cover != "covers/7f3a2c.webp" || !slices.Equal(got.Tags, []string{"日记", "家里"}) {
		t.Errorf("cover/tags = %q/%v", got.Cover, got.Tags)
	}
	if !got.Created.Equal(n.Created) || !got.Updated.Equal(savedAt) {
		t.Errorf("created/updated = %v/%v", got.Created, got.Updated)
	}
	old := filepath.Join(root, "notes", "三月.md")
	if _, err := os.Stat(old); !errors.Is(err, fs.ErrNotExist) {
		t.Error("the old file is still there")
	}
	path := filepath.Join(root, "notes", "四月.md")
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	// 交接坑 19：mtime 必须是写进去那份文件在 rename 前的，不能提交后再 stat。
	if got.MTime != info.ModTime().UnixMilli() {
		t.Errorf("returned mtime = %d, on disk %d", got.MTime, info.ModTime().UnixMilli())
	}
	assertDirsEmpty(t, root, library.StagedDir, library.JournalDir)

	// 索引已经换成新路径：同一篇还能接着存正文，List 也只看得到新路径。
	saved := s.SaveBody(SaveInput{ID: n.ID, Path: got.Path, Gen: genOf(s), Body: "\n改后正文\n", BaseMTime: got.MTime})
	if !saved.OK {
		t.Fatalf("SaveBody() after a rename = %+v", saved)
	}
	if findNote(t, listed(t, s), "notes/四月.md").Body != "\n改后正文\n" {
		t.Error("List does not see the saved body under the new path")
	}
}

func TestUpdateMetaChangesTitleAndTagsAtOnce(t *testing.T) {
	s, root, n := setupSave(t)
	title, tags := "四月", []string{"春天"}

	got := mustUpdateMeta(t, s, MetaInput{ID: n.ID, Path: n.Path, BaseMTime: n.MTime, Gen: genOf(s), Title: &title, Tags: &tags})

	if got.Path != "notes/四月.md" || !slices.Equal(got.Tags, tags) {
		t.Errorf("path/tags = %q/%v", got.Path, got.Tags)
	}
	info, err := os.Stat(filepath.Join(root, "notes", "四月.md"))
	if err != nil {
		t.Fatal(err)
	}
	content := readFile(t, filepath.Join(root, "notes", "四月.md"))
	again := note.Parse("notes/四月.md", []byte(content), info.ModTime())
	if !slices.Equal(again.Tags, tags) || again.Body != "\n旧正文\n" || again.ID != n.ID {
		t.Errorf("on disk = %+v", again)
	}
	if again.Cover != "covers/7f3a2c.webp" {
		t.Errorf("cover = %q", again.Cover)
	}
	if _, err := os.Stat(filepath.Join(root, "notes", "三月.md")); !errors.Is(err, fs.ErrNotExist) {
		t.Error("the old file is still there")
	}
	assertDirsEmpty(t, root, library.StagedDir, library.JournalDir)
}

func TestUpdateMetaAddsANumberWhenTheNameIsTaken(t *testing.T) {
	s, root, n := setupSave(t)
	writeNote(t, root, "notes/四月.md", "---\nid: other\n---\n别的\n")
	writeNote(t, root, "notes/APRIL.md", "---\nid: other-case\n---\n大小写重名\n")

	title := "四月"
	got := mustUpdateMeta(t, s, MetaInput{ID: n.ID, Path: n.Path, BaseMTime: n.MTime, Gen: genOf(s), Title: &title})
	if got.Path != "notes/四月 (2).md" {
		t.Errorf("first collision = %q, want notes/四月 (2).md", got.Path)
	}
	// 大小写算同一个名字：APRIL.md 已经占了 april.md。
	april := "april"
	got = mustUpdateMeta(t, s, MetaInput{ID: got.ID, Path: got.Path, BaseMTime: got.MTime, Gen: genOf(s), Title: &april})
	if got.Path != "notes/april (2).md" {
		t.Errorf("case-insensitive collision = %q, want notes/april (2).md", got.Path)
	}
	// 两篇都占着时再加一个 (3)。
	writeNote(t, root, "notes/五月.md", "---\nid: may\n---\nm\n")
	writeNote(t, root, "notes/五月 (2).md", "---\nid: may-2\n---\nm2\n")
	may := "五月"
	got = mustUpdateMeta(t, s, MetaInput{ID: got.ID, Path: got.Path, BaseMTime: got.MTime, Gen: genOf(s), Title: &may})
	if got.Path != "notes/五月 (3).md" {
		t.Errorf("second collision = %q, want notes/五月 (3).md", got.Path)
	}
}

func TestUpdateMetaTreatsADirectoryAsANameTaken(t *testing.T) {
	s, root, n := setupSave(t)
	if err := os.Mkdir(filepath.Join(root, "notes", "四月.md"), 0o755); err != nil {
		t.Fatal(err)
	}

	title := "四月"
	if got := mustUpdateMeta(t, s, MetaInput{ID: n.ID, Path: n.Path, BaseMTime: n.MTime, Gen: genOf(s), Title: &title}); got.Path != "notes/四月 (2).md" {
		t.Errorf("path = %q, want notes/四月 (2).md", got.Path)
	}
	// 同名目录也是别人的东西，事务不能把它当旧文件挪走。
	if info, err := os.Stat(filepath.Join(root, "notes", "四月.md")); err != nil || !info.IsDir() {
		t.Errorf("the directory was touched: %v, %v", info, err)
	}
}

func TestUpdateMetaRejectsAnEmptyTitleWithoutWriting(t *testing.T) {
	s, root, n := setupSave(t)
	path := filepath.Join(root, "notes", "三月.md")
	before := readFile(t, path)
	title := "   "

	res := s.UpdateMeta(MetaInput{ID: n.ID, Path: n.Path, BaseMTime: n.MTime, Gen: genOf(s), Title: &title})

	if res.OK || res.Code != 1002 || res.Op != "UpdateMeta" {
		t.Errorf("UpdateMeta() = %+v, want 1002 TitleEmpty", res)
	}
	if readFile(t, path) != before {
		t.Error("the file was written")
	}
}

func TestUpdateMetaRejectsATooLongTitleWithoutWriting(t *testing.T) {
	s, root, n := setupSave(t)
	path := filepath.Join(root, "notes", "三月.md")
	before := readFile(t, path)
	title := strings.Repeat("字", note.MaxTitleLen+1)

	res := s.UpdateMeta(MetaInput{ID: n.ID, Path: n.Path, BaseMTime: n.MTime, Gen: genOf(s), Title: &title})

	if res.OK || res.Code != 1003 || res.Detail != "80" {
		t.Errorf("UpdateMeta() = %+v, want 1003 with detail 80", res)
	}
	if readFile(t, path) != before {
		t.Error("the file was written")
	}
}

func TestUpdateMetaWithoutAChangeWritesNothing(t *testing.T) {
	s, root, n := setupSave(t)
	path := filepath.Join(root, "notes", "三月.md")
	before := readFile(t, path)
	sameTitle, sameTags := n.Title, slices.Clone(n.Tags)
	base := MetaInput{ID: n.ID, Path: n.Path, BaseMTime: n.MTime, Gen: genOf(s)}
	sameTitleInput := base
	sameTitleInput.Title = &sameTitle
	sameTagsInput := base
	sameTagsInput.Tags = &sameTags
	for name, in := range map[string]MetaInput{
		"no fields":  base,
		"same title": sameTitleInput,
		"same tags":  sameTagsInput,
	} {
		got := mustUpdateMeta(t, s, in)
		if got.Path != n.Path || got.MTime != n.MTime || !got.Updated.Equal(n.Updated) {
			t.Errorf("%s: path/mtime/updated = %q/%d/%v, want them unchanged", name, got.Path, got.MTime, got.Updated)
		}
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if info.ModTime().UnixMilli() != n.MTime {
		t.Error("the file was rewritten even though nothing changed")
	}
	if readFile(t, path) != before {
		t.Error("the file content changed")
	}
	assertDirsEmpty(t, root, library.StagedDir, library.JournalDir)
}

func TestUpdateMetaIgnoresACaseOnlyTitleChange(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "notes/Notes.md", "---\nid: abc\n---\n正文\n")
	path := filepath.Join(root, "notes", "Notes.md")
	setMTime(t, path, time.Date(2020, 1, 1, 0, 0, 0, 0, time.UTC))
	s := startWith(t, root)
	n := findNote(t, listed(t, s), "notes/Notes.md")

	title := "notes"
	got := mustUpdateMeta(t, s, MetaInput{ID: n.ID, Path: n.Path, BaseMTime: n.MTime, Gen: genOf(s), Title: &title})

	if got.Path != "notes/Notes.md" || got.Title != "Notes" {
		t.Errorf("path/title = %q/%q, want the file left alone", got.Path, got.Title)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if info.ModTime().UnixMilli() != n.MTime {
		t.Error("the file was renamed for a case-only change")
	}
}

func TestUpdateMetaWritesTagsWhenOnlyTheTitleCaseChanged(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "notes/Notes.md", "---\nid: abc\n---\n正文\n")
	path := filepath.Join(root, "notes", "Notes.md")
	setMTime(t, path, time.Date(2020, 1, 1, 0, 0, 0, 0, time.UTC))
	s := startWith(t, root)
	n := findNote(t, listed(t, s), "notes/Notes.md")

	title, tags := "notes", []string{"新标签"}
	got := mustUpdateMeta(t, s, MetaInput{ID: n.ID, Path: n.Path, BaseMTime: n.MTime, Gen: genOf(s), Title: &title, Tags: &tags})

	if got.Path != "notes/Notes.md" || !slices.Equal(got.Tags, tags) {
		t.Errorf("path/tags = %q/%v", got.Path, got.Tags)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if info.ModTime().UnixMilli() == n.MTime {
		t.Error("the tags were not written")
	}
	again := note.Parse("notes/Notes.md", []byte(readFile(t, path)), info.ModTime())
	if !slices.Equal(again.Tags, tags) || again.Body != "正文\n" {
		t.Errorf("on disk = %+v", again)
	}
	assertDirsEmpty(t, root, library.StagedDir, library.JournalDir)
}

func TestUpdateMetaCleansTheFileName(t *testing.T) {
	s, root, n := setupSave(t)
	title := `问/号:测试*?`

	got := mustUpdateMeta(t, s, MetaInput{ID: n.ID, Path: n.Path, BaseMTime: n.MTime, Gen: genOf(s), Title: &title})

	if got.Path != "notes/问-号-测试--.md" {
		t.Errorf("path = %q", got.Path)
	}
	if _, err := os.Stat(filepath.Join(root, filepath.FromSlash(got.Path))); err != nil {
		t.Errorf("the renamed file is not there: %v", err)
	}
}

func TestUpdateMetaRefusesAReplacedFile(t *testing.T) {
	s, root, n := setupSave(t)
	writeNote(t, root, "notes/三月.md", "---\nid: another\n---\n别人的正文\n")
	path := filepath.Join(root, "notes", "三月.md")
	before := readFile(t, path)
	title := "四月"

	res := s.UpdateMeta(MetaInput{ID: n.ID, Path: n.Path, BaseMTime: n.MTime, Gen: genOf(s), Title: &title})

	if res.OK || res.Code != 2004 {
		t.Errorf("UpdateMeta() = %+v, want 2004 ExternallyChanged", res)
	}
	if readFile(t, path) != before {
		t.Error("the replaced file was overwritten")
	}
	if _, err := os.Stat(filepath.Join(root, "notes", "四月.md")); !errors.Is(err, fs.ErrNotExist) {
		t.Error("a new file was written for a note whose file had been replaced")
	}
}

func TestUpdateMetaTargetsOneOfDuplicateIDsByPath(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "a.md", "---\nid: dup\n---\na\n")
	writeNote(t, root, "b.md", "---\nid: dup\n---\nb\n")
	s := startWith(t, root)
	list := listed(t, s)
	a := findNote(t, list, "a.md")
	b := findNote(t, list, "b.md")
	beforeB := readFile(t, filepath.Join(root, "b.md"))
	title := "新名字"

	got := mustUpdateMeta(t, s, MetaInput{ID: a.ID, Path: a.Path, BaseMTime: a.MTime, Gen: genOf(s), Title: &title})
	if got.Path != "新名字.md" {
		t.Fatalf("UpdateMeta() = %+v, want the renamed copy", got)
	}
	if readFile(t, filepath.Join(root, "b.md")) != beforeB {
		t.Error("b.md was written")
	}
	paths, seen := snapshotServiceIndex(s)
	if !slices.Contains(paths[a.ID], "新名字.md") || !slices.Contains(paths[a.ID], "b.md") || len(paths[a.ID]) != 2 {
		t.Errorf("paths after renaming one duplicate = %v, want b.md and 新名字.md", paths)
	}
	if _, ok := seen["a.md"]; ok || seen["b.md"].ID != a.ID || seen["新名字.md"].ID != a.ID {
		t.Errorf("seen after renaming one duplicate = %v", seen)
	}
	if res := s.SaveBody(saveOf(s, b, "\n幸存保存\n")); !res.OK {
		t.Errorf("SaveBody(survivor) after renaming the other copy = %+v", res)
	}
	wrong := MetaInput{ID: a.ID, Path: "not-a.md", BaseMTime: a.MTime, Gen: genOf(s), Title: &title}
	if res := s.UpdateMeta(wrong); res.OK || res.Code != 1001 {
		t.Errorf("UpdateMeta(wrong path) = %+v, want 1001", res)
	}
}

func TestUpdateMetaUnknownIDIsNotFound(t *testing.T) {
	s, root, _ := setupSave(t)
	title := "四月"
	res := s.UpdateMeta(MetaInput{ID: "nope", Path: "nope.md", BaseMTime: 1, Gen: genOf(s), Title: &title})
	if res.OK || res.Code != 1001 {
		t.Errorf("UpdateMeta() = %+v, want 1001", res)
	}
	if _, err := os.Stat(filepath.Join(root, "notes", "四月.md")); !errors.Is(err, fs.ErrNotExist) {
		t.Error("an unknown id still wrote a file")
	}
}

func TestUpdateMetaWithoutRootIsNotFound(t *testing.T) {
	s := New(t.TempDir())
	title := "四月"
	res := s.UpdateMeta(MetaInput{ID: "x", Path: "x.md", BaseMTime: 1, Gen: 1, Title: &title})
	if res.OK || res.Code != 1001 {
		t.Errorf("UpdateMeta() = %+v, want 1001 NoteNotFound", res)
	}
}

func TestUpdateMetaOfADeletedFileIsNotFound(t *testing.T) {
	s, root, n := setupSave(t)
	path := filepath.Join(root, "notes", "三月.md")
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	tags := []string{"x"}

	res := s.UpdateMeta(MetaInput{ID: n.ID, Path: n.Path, BaseMTime: n.MTime, Gen: genOf(s), Tags: &tags})

	if res.OK || res.Code != 1001 {
		t.Errorf("UpdateMeta() = %+v, want 1001", res)
	}
	if _, err := os.Stat(path); !errors.Is(err, fs.ErrNotExist) {
		t.Error("the update recreated a file that had been deleted")
	}
}

func TestUpdateMetaShapeOnTheWire(t *testing.T) {
	s, _, n := setupSave(t)
	title := "四月"
	b, err := json.Marshal(s.UpdateMeta(MetaInput{ID: n.ID, Path: n.Path, BaseMTime: n.MTime, Gen: genOf(s), Title: &title}), jsontext.EscapeForJS(true))
	if err != nil {
		t.Fatal(err)
	}
	got := string(b)
	want := `{"ok":true,"data":{"id":"7f3a2c","cover":"covers/7f3a2c.webp","tags":["日记","家里"],"created":"2026-12-01T09:00:00Z","updated":"2026-12-12T12:00:00Z","title":"四月","path":"notes/四月.md","body":"\n旧正文\n","mtime":`
	if !strings.HasPrefix(got, want) || !strings.HasSuffix(got, "}}") {
		t.Errorf("wire =\n%s\nwant prefix\n%s", got, want)
	}
}

func TestUpdateMetaGivesAPlainFileFrontmatterWhenRenaming(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "notes/随手记.md", "想到就写。\n")
	path := filepath.Join(root, "notes", "随手记.md")
	setMTime(t, path, time.Date(2020, 1, 1, 0, 0, 0, 0, time.UTC))
	s := startWith(t, root)
	n := findNote(t, listed(t, s), "notes/随手记.md")

	title := "新名字"
	got := mustUpdateMeta(t, s, MetaInput{ID: n.ID, Path: n.Path, BaseMTime: n.MTime, Gen: genOf(s), Title: &title})

	if got.Path != "notes/新名字.md" || got.ID != n.ID || got.Body != "想到就写。\n" {
		t.Errorf("got = %+v", got)
	}
	// 派生的 id 写进 frontmatter：下次 List 从文件里读到的还是它，不随路径变。
	if again := findNote(t, listed(t, s), "notes/新名字.md"); again.ID != n.ID {
		t.Errorf("id after the rename = %q, want %q", again.ID, n.ID)
	}
}
