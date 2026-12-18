package service

import (
	"context"
	"encoding/json/jsontext"
	json "encoding/json/v2"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/egoist/mygo"

	"tangzhi/internal/library"
	"tangzhi/internal/note"
)

func TestDeleteOneOfDuplicateIDKeepsSurvivorAndRejectsOldTarget(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "notes/a.md", "---\nid: dup\n---\n同内容\n")
	writeNote(t, root, "notes/b.md", "---\nid: dup\n---\n同内容\n")
	at := time.Date(2030, 1, 2, 3, 4, 5, 0, time.UTC)
	setMTime(t, filepath.Join(root, "notes", "a.md"), at)
	setMTime(t, filepath.Join(root, "notes", "b.md"), at)
	s := startWith(t, root)
	list := listed(t, s)
	a := findNote(t, list, "notes/a.md")
	b := findNote(t, list, "notes/b.md")
	if a.MTime != b.MTime {
		t.Fatalf("setup mtimes differ: %d vs %d", a.MTime, b.MTime)
	}
	events := captureWatch(s)

	if err := os.Remove(filepath.Join(root, "notes", "a.md")); err != nil {
		t.Fatal(err)
	}
	s.pollWatch()
	if len(*events) != 1 || (*events)[0].Kind != "removed" || (*events)[0].ID != "dup" || (*events)[0].Path != "notes/a.md" || (*events)[0].Gen != genOf(s) {
		t.Fatalf("events = %+v, want one removed for notes/a.md", *events)
	}
	paths, seen := snapshotServiceIndex(s)
	if !slices.Equal(paths["dup"], []string{"notes/b.md"}) {
		t.Errorf("paths = %v, want only notes/b.md", paths)
	}
	if len(seen) != 1 || seen["notes/b.md"].ID != "dup" {
		t.Errorf("seen = %v, want only notes/b.md", seen)
	}
	if got := listPaths(listed(t, s)); !slices.Equal(got, []string{"notes/b.md"}) {
		t.Errorf("List paths = %v, want notes/b.md", got)
	}

	gen := genOf(s)
	tags := []string{"旧请求"}
	pngData := b64(coverPNG(t, 2, 2, true))
	trashCalls := stubTrash(t, func(string) (string, error) {
		return "", errors.New("unexpected trash call")
	})
	oldPopup, oldShow := popupNoteMenu, showInFolder
	t.Cleanup(func() { popupNoteMenu, showInFolder = oldPopup, oldShow })
	popups := 0
	popupNoteMenu = func(*mygo.Menu, context.Context, int, int) { popups++ }
	showInFolder = func(string) {}
	beforeB := readFile(t, filepath.Join(root, "notes", "b.md"))

	oldSave := SaveInput{ID: "dup", Path: "notes/a.md", Body: "x", BaseMTime: a.MTime, Gen: gen}
	oldMeta := MetaInput{ID: "dup", Path: "notes/a.md", BaseMTime: a.MTime, Gen: gen, Tags: &tags}
	oldRef := NoteRefInput{ID: "dup", Path: "notes/a.md", BaseMTime: a.MTime, Gen: gen}
	oldImage := ImageInput{ID: "dup", Path: "notes/a.md", Data: pngData, BaseMTime: a.MTime, Gen: gen}
	oldMenu := NoteMenuInput{ID: "dup", Path: "notes/a.md", Gen: gen}
	for name, res := range map[string]Result{
		"SaveBody":     s.SaveBody(oldSave),
		"UpdateMeta":   s.UpdateMeta(oldMeta),
		"Duplicate":    s.Duplicate(oldRef),
		"Delete":       s.Delete(oldRef),
		"SaveImage":    s.SaveImage(oldImage),
		"OpenNoteMenu": s.OpenNoteMenu(context.Background(), oldMenu),
	} {
		if res.OK || res.Code != 1001 {
			t.Errorf("%s with deleted target = %+v, want 1001", name, res)
		}
	}
	if len(*trashCalls) != 0 {
		t.Errorf("trash was called for the deleted old target: %v", *trashCalls)
	}
	if popups != 0 {
		t.Errorf("menu was shown %d times for the deleted target", popups)
	}
	if !dirEmpty(t, root, library.MediaDir) {
		t.Error("a rejected SaveImage wrote media files")
	}
	if got := readFile(t, filepath.Join(root, "notes", "b.md")); got != beforeB {
		t.Errorf("survivor changed by old target requests: %q", got)
	}

	// 幸存文件自己的目标证据仍然有效。
	if res := s.SaveBody(saveOf(s, b, "\n幸存改写\n")); !res.OK {
		t.Fatalf("SaveBody(survivor target) = %+v", res)
	}
	if got := findNote(t, listed(t, s), "notes/b.md"); got.Body != "\n幸存改写\n" {
		t.Errorf("survivor after save = %+v", got)
	}
}

func TestOldTargetBeforeWatchPollCannotReachSurvivor(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "notes/a.md", "---\nid: dup\n---\n同内容\n")
	writeNote(t, root, "notes/b.md", "---\nid: dup\n---\n同内容\n")
	at := time.Date(2030, 1, 2, 3, 4, 5, 0, time.UTC)
	setMTime(t, filepath.Join(root, "notes", "a.md"), at)
	setMTime(t, filepath.Join(root, "notes", "b.md"), at)
	s := startWith(t, root)
	list := listed(t, s)
	a := findNote(t, list, "notes/a.md")
	b := findNote(t, list, "notes/b.md")
	gen := genOf(s)

	// 外部在旧确认/旧菜单提交前删掉 a，监听还来不及更新索引。
	if err := os.Remove(filepath.Join(root, "notes", "a.md")); err != nil {
		t.Fatal(err)
	}
	beforeB := readFile(t, filepath.Join(root, "notes", "b.md"))
	trashCalls := stubTrash(t, func(string) (string, error) {
		return "", errors.New("unexpected trash call")
	})
	oldPopup, oldShow := popupNoteMenu, showInFolder
	t.Cleanup(func() { popupNoteMenu, showInFolder = oldPopup, oldShow })
	popups := 0
	popupNoteMenu = func(*mygo.Menu, context.Context, int, int) { popups++ }
	showInFolder = func(string) {}
	tags := []string{"旧请求"}
	pngData := b64(coverPNG(t, 2, 2, true))

	oldSave := SaveInput{ID: "dup", Path: "notes/a.md", Body: "x", BaseMTime: a.MTime, Gen: gen}
	oldMeta := MetaInput{ID: "dup", Path: "notes/a.md", BaseMTime: a.MTime, Gen: gen, Tags: &tags}
	oldRef := NoteRefInput{ID: "dup", Path: "notes/a.md", BaseMTime: a.MTime, Gen: gen}
	oldImage := ImageInput{ID: "dup", Path: "notes/a.md", Data: pngData, BaseMTime: a.MTime, Gen: gen}
	oldMenu := NoteMenuInput{ID: "dup", Path: "notes/a.md", Gen: gen}
	for name, res := range map[string]Result{
		"SaveBody":     s.SaveBody(oldSave),
		"UpdateMeta":   s.UpdateMeta(oldMeta),
		"Duplicate":    s.Duplicate(oldRef),
		"Delete":       s.Delete(oldRef),
		"SaveImage":    s.SaveImage(oldImage),
		"OpenNoteMenu": s.OpenNoteMenu(context.Background(), oldMenu),
	} {
		if res.OK || res.Code != 1001 {
			t.Errorf("%s before watch poll = %+v, want 1001", name, res)
		}
	}
	if len(*trashCalls) != 0 || popups != 0 {
		t.Errorf("old target reached side effects: trash=%v popups=%d", *trashCalls, popups)
	}
	if !dirEmpty(t, root, library.MediaDir) {
		t.Error("a rejected SaveImage wrote media files")
	}
	if got := readFile(t, filepath.Join(root, "notes", "b.md")); got != beforeB {
		t.Errorf("survivor changed before watch poll: %q", got)
	}
	if res := s.SaveBody(saveOf(s, b, "\n幸存改写\n")); !res.OK {
		t.Errorf("SaveBody(survivor target) = %+v, want ok", res)
	}
}

func TestRenameEventCarriesPreviousPathAndOldTargetIsRejected(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "notes/a.md", "---\nid: A\n---\n正文未变\n")
	s := startWith(t, root)
	old := findNote(t, listed(t, s), "notes/a.md")
	events := captureWatch(s)
	if err := os.Rename(filepath.Join(root, "notes", "a.md"), filepath.Join(root, "notes", "c.md")); err != nil {
		t.Fatal(err)
	}
	s.pollWatch()
	if len(*events) != 1 {
		t.Fatalf("events = %+v, want one updated rename", *events)
	}
	ev := (*events)[0]
	if ev.Kind != "updated" || ev.Gen != genOf(s) || ev.Path != "notes/c.md" || ev.PreviousPath != "notes/a.md" ||
		ev.Note == nil || ev.Note.ID != "A" || ev.Note.Path != "notes/c.md" || ev.Note.Body != "正文未变\n" {
		t.Fatalf("event = %+v, want updated with previousPath notes/a.md and path notes/c.md", ev)
	}
	paths, seen := snapshotServiceIndex(s)
	if !slices.Equal(paths["A"], []string{"notes/c.md"}) || len(seen) != 1 || seen["notes/c.md"].ID != "A" {
		t.Errorf("paths=%v seen=%v, want only notes/c.md", paths, seen)
	}
	if res := s.SaveBody(SaveInput{ID: "A", Path: "notes/a.md", Body: "x", BaseMTime: old.MTime, Gen: genOf(s)}); res.OK || res.Code != 1001 {
		t.Errorf("SaveBody(old rename path) = %+v, want 1001", res)
	}
	if res := s.Delete(NoteRefInput{ID: "A", Path: "notes/a.md", BaseMTime: old.MTime, Gen: genOf(s)}); res.OK || res.Code != 1001 {
		t.Errorf("Delete(old rename path) = %+v, want 1001", res)
	}
	if res := s.SaveBody(saveOf(s, *ev.Note, "\n新路径保存\n")); !res.OK {
		t.Errorf("SaveBody(new rename target) = %+v, want ok", res)
	}
}

func TestCopySameIDStaysAddedAndBothPathsWritable(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "notes/a.md", "---\nid: A\n---\n原篇\n")
	s := startWith(t, root)
	listed(t, s)
	events := captureWatch(s)
	writeNote(t, root, "notes/b.md", "---\nid: A\n---\n副本\n")
	s.pollWatch()
	if len(*events) != 1 || (*events)[0].Kind != "added" || (*events)[0].Path != "notes/b.md" || (*events)[0].PreviousPath != "" {
		t.Fatalf("events = %+v, want one added copy at notes/b.md", *events)
	}
	paths, seen := snapshotServiceIndex(s)
	if !slices.Equal(paths["A"], []string{"notes/a.md", "notes/b.md"}) || len(seen) != 2 {
		t.Fatalf("paths=%v seen=%v, want both paths", paths, seen)
	}
	a := seen["notes/a.md"]
	b := seen["notes/b.md"]
	if res := s.SaveBody(saveOf(s, a, "\n原篇改\n")); !res.OK {
		t.Errorf("SaveBody(a) = %+v, want ok", res)
	}
	if res := s.SaveBody(saveOf(s, b, "\n副本改\n")); !res.OK {
		t.Errorf("SaveBody(b) = %+v, want ok", res)
	}
	if got := readFile(t, filepath.Join(root, "notes", "a.md")); !strings.Contains(got, "原篇改") {
		t.Errorf("a.md = %q", got)
	}
	if got := readFile(t, filepath.Join(root, "notes", "b.md")); !strings.Contains(got, "副本改") {
		t.Errorf("b.md = %q", got)
	}
}

func TestSaveImageTargetsExplicitPathAndRejectsReplacedTarget(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "notes/a.md", "---\nid: dup\n---\na\n")
	writeNote(t, root, "notes/b.md", "---\nid: dup\n---\nb\n")
	setMTime(t, filepath.Join(root, "notes", "a.md"), time.Date(2020, 1, 1, 0, 0, 0, 0, time.UTC))
	setMTime(t, filepath.Join(root, "notes", "b.md"), time.Date(2021, 1, 1, 0, 0, 0, 0, time.UTC))
	s := startWith(t, root)
	list := listed(t, s)
	a := findNote(t, list, "notes/a.md")
	b := findNote(t, list, "notes/b.md")
	pngData := b64(coverPNG(t, 2, 2, true))

	res := s.SaveImage(imageOf(s, b, pngData))
	if !res.OK {
		t.Fatalf("SaveImage(b target) = %+v, want ok", res)
	}
	stale := imageOf(s, a, pngData)
	stale.Path = b.Path // b 的路径配上 a 的基线，版本不符
	if res := s.SaveImage(stale); res.OK || res.Code != 2004 {
		t.Errorf("SaveImage(wrong base for path) = %+v, want 2004", res)
	}
	pathA := filepath.Join(root, "notes", "a.md")
	replacement := "---\nid: other\n---\na\n"
	hookReplaceTarget(t, pathA, replacement, time.UnixMilli(a.MTime))
	if res := s.SaveImage(imageOf(s, a, pngData)); res.OK || res.Code != 2004 {
		t.Errorf("SaveImage(replaced target) = %+v, want 2004", res)
	}
}

func TestUpdateMetaRejectsBodyAndRequiresCurrentBase(t *testing.T) {
	s, root, n := setupSave(t)
	path := filepath.Join(root, "notes", "三月.md")
	before := readFile(t, path)
	body := "草稿正文"
	title := "四月"

	res := s.UpdateMeta(MetaInput{ID: n.ID, Path: n.Path, BaseMTime: n.MTime, Gen: genOf(s), Title: &title, Body: &body})
	if res.OK || res.Code != 1004 || res.Op != "UpdateMeta" {
		t.Fatalf("UpdateMeta(with body) = %+v, want 1004 MetaInvalid", res)
	}
	if readFile(t, path) != before {
		t.Error("UpdateMeta with body changed the file")
	}
	if _, err := os.Stat(filepath.Join(root, "notes", "四月.md")); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("UpdateMeta with body created a renamed file: %v", err)
	}

	tags := []string{"新标签"}
	res = s.UpdateMeta(MetaInput{ID: n.ID, Path: n.Path, BaseMTime: n.MTime - 1000, Gen: genOf(s), Tags: &tags})
	if res.OK || res.Code != 2004 || res.Op != "UpdateMeta" {
		t.Errorf("UpdateMeta(stale baseMtime) = %+v, want 2004", res)
	}
	if readFile(t, path) != before {
		t.Error("UpdateMeta with stale base changed the file")
	}
}

func TestCreateRequiresGenerationAndWritesBody(t *testing.T) {
	root := t.TempDir()
	s := startWith(t, root)
	title := "草稿"
	body := "\n另存正文\n"

	res := s.Create(MetaInput{Title: &title, Body: &body})
	if res.OK || res.Code != 1001 || res.Op != "Create" {
		t.Fatalf("Create(no gen) = %+v, want 1001", res)
	}
	res = s.Create(MetaInput{Title: &title, Body: &body, Gen: genOf(s) + 1})
	if res.OK || res.Code != 1001 {
		t.Fatalf("Create(wrong gen) = %+v, want 1001", res)
	}
	if files := noteFiles(t, root); len(files) != 0 {
		t.Fatalf("rejected Create wrote files: %v", files)
	}

	// Create 只要求 gen；path/baseMtime 不要求，Body 一次写入正文。
	res = s.Create(MetaInput{Title: &title, Body: &body, Gen: genOf(s)})
	if !res.OK {
		t.Fatalf("Create(with gen and body) = %+v", res)
	}
	n := res.Data.(note.Note)
	if n.Path != "草稿.md" || n.Body != "\n另存正文\n" {
		t.Errorf("created note = %+v", n)
	}
	disk := note.Parse(n.Path, []byte(readFile(t, filepath.Join(root, "草稿.md"))), mustStat(t, filepath.Join(root, "草稿.md")).ModTime())
	if disk.ID != n.ID || disk.Body != "\n另存正文\n" {
		t.Errorf("on disk = %+v", disk)
	}
	if paths, seen := snapshotServiceIndex(s); !slices.Equal(paths[n.ID], []string{"草稿.md"}) || seen["草稿.md"].Body != "\n另存正文\n" {
		t.Errorf("index paths=%v seen=%v", paths, seen)
	}
}

func TestWriteRequestsRejectMissingTargetEvidence(t *testing.T) {
	s, root, n := setupSave(t)
	before := readFile(t, filepath.Join(root, "notes", "三月.md"))
	gen := genOf(s)
	tags := []string{"x"}
	title := "四月"
	pngData := b64(coverPNG(t, 2, 2, true))

	trashCalls := stubTrash(t, func(string) (string, error) {
		return "", errors.New("unexpected trash call")
	})
	oldPopup, oldShow := popupNoteMenu, showInFolder
	t.Cleanup(func() { popupNoteMenu, showInFolder = oldPopup, oldShow })
	popups := 0
	popupNoteMenu = func(*mygo.Menu, context.Context, int, int) { popups++ }
	showInFolder = func(string) {}

	cases := []struct {
		name string
		res  Result
		code int
	}{
		{"SaveBody missing path", s.SaveBody(SaveInput{ID: n.ID, Body: "x", BaseMTime: n.MTime, Gen: gen}), 1001},
		{"SaveBody missing base", s.SaveBody(SaveInput{ID: n.ID, Path: n.Path, Body: "x", Gen: gen}), 1001},
		{"SaveBody missing gen", s.SaveBody(SaveInput{ID: n.ID, Path: n.Path, Body: "x", BaseMTime: n.MTime}), 1001},
		{"SaveBody wrong path", s.SaveBody(SaveInput{ID: n.ID, Path: "notes/别的.md", Body: "x", BaseMTime: n.MTime, Gen: gen}), 1001},
		{"UpdateMeta missing path", s.UpdateMeta(MetaInput{ID: n.ID, BaseMTime: n.MTime, Gen: gen, Tags: &tags}), 1001},
		{"UpdateMeta missing base", s.UpdateMeta(MetaInput{ID: n.ID, Path: n.Path, Gen: gen, Tags: &tags}), 1001},
		{"UpdateMeta missing gen", s.UpdateMeta(MetaInput{ID: n.ID, Path: n.Path, BaseMTime: n.MTime, Tags: &tags}), 1001},
		{"UpdateMeta wrong path", s.UpdateMeta(MetaInput{ID: n.ID, Path: "notes/别的.md", BaseMTime: n.MTime, Gen: gen, Title: &title}), 1001},
		{"Duplicate missing path", s.Duplicate(NoteRefInput{ID: n.ID, BaseMTime: n.MTime, Gen: gen}), 1001},
		{"Duplicate missing base", s.Duplicate(NoteRefInput{ID: n.ID, Path: n.Path, Gen: gen}), 1001},
		{"Duplicate missing gen", s.Duplicate(NoteRefInput{ID: n.ID, Path: n.Path, BaseMTime: n.MTime}), 1001},
		{"Delete missing path", s.Delete(NoteRefInput{ID: n.ID, BaseMTime: n.MTime, Gen: gen}), 1001},
		{"Delete missing base", s.Delete(NoteRefInput{ID: n.ID, Path: n.Path, Gen: gen}), 1001},
		{"Delete missing gen", s.Delete(NoteRefInput{ID: n.ID, Path: n.Path, BaseMTime: n.MTime}), 1001},
		{"SaveImage missing path", s.SaveImage(ImageInput{ID: n.ID, Data: pngData, BaseMTime: n.MTime, Gen: gen}), 1001},
		{"SaveImage missing base", s.SaveImage(ImageInput{ID: n.ID, Path: n.Path, Data: pngData, Gen: gen}), 1001},
		{"SaveImage missing gen", s.SaveImage(ImageInput{ID: n.ID, Path: n.Path, Data: pngData, BaseMTime: n.MTime}), 1001},
		{"OpenNoteMenu missing path", s.OpenNoteMenu(context.Background(), NoteMenuInput{ID: n.ID, Gen: gen}), 1001},
		{"OpenNoteMenu missing gen", s.OpenNoteMenu(context.Background(), NoteMenuInput{ID: n.ID, Path: n.Path}), 1001},
		{"Create missing gen", s.Create(MetaInput{Title: &title}), 1001},
	}
	for _, c := range cases {
		if c.res.OK || c.res.Code != c.code || c.res.Op == "" {
			t.Errorf("%s = %+v, want %d", c.name, c.res, c.code)
		}
	}
	if len(*trashCalls) != 0 || popups != 0 {
		t.Errorf("rejected requests reached side effects: trash=%v popups=%d", *trashCalls, popups)
	}
	if !dirEmpty(t, root, library.MediaDir) {
		t.Error("rejected SaveImage wrote media files")
	}
	if got := readFile(t, filepath.Join(root, "notes", "三月.md")); got != before {
		t.Errorf("rejected requests changed the note: %q", got)
	}
	if _, err := os.Stat(filepath.Join(root, "notes", "四月.md")); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("rejected UpdateMeta created a renamed file: %v", err)
	}
	if files := noteFiles(t, root); !slices.Equal(files, []string{"notes/三月.md"}) {
		t.Errorf("rejected requests wrote notes: %v", files)
	}
}

func TestStaleGenerationRejectsAllWriteRequestsAfterRootSwitch(t *testing.T) {
	s, rootA, n := setupSave(t)
	oldGen := genOf(s)
	oldRef := refOf(s, n)
	title := "四月"
	tags := []string{"x"}
	pngData := b64(coverPNG(t, 2, 2, true))
	rootB := t.TempDir()
	s.setRoot(rootB)

	trashCalls := stubTrash(t, func(string) (string, error) {
		return "", errors.New("unexpected trash call")
	})
	oldPopup, oldShow := popupNoteMenu, showInFolder
	t.Cleanup(func() { popupNoteMenu, showInFolder = oldPopup, oldShow })
	popups := 0
	popupNoteMenu = func(*mygo.Menu, context.Context, int, int) { popups++ }
	showInFolder = func(string) {}

	cases := []struct {
		name string
		res  Result
	}{
		{"SaveBody", s.SaveBody(SaveInput{ID: n.ID, Path: n.Path, Body: "x", BaseMTime: n.MTime, Gen: oldGen})},
		{"UpdateMeta", s.UpdateMeta(MetaInput{ID: n.ID, Path: n.Path, BaseMTime: n.MTime, Gen: oldGen, Tags: &tags})},
		{"Duplicate", s.Duplicate(oldRef)},
		{"Delete", s.Delete(oldRef)},
		{"SaveImage", s.SaveImage(ImageInput{ID: n.ID, Path: n.Path, Data: pngData, BaseMTime: n.MTime, Gen: oldGen})},
		{"OpenNoteMenu", s.OpenNoteMenu(context.Background(), NoteMenuInput{ID: n.ID, Path: n.Path, Gen: oldGen})},
		{"Create", s.Create(MetaInput{Title: &title, Gen: oldGen})},
	}
	for _, c := range cases {
		if c.res.OK || c.res.Code != 1001 {
			t.Errorf("%s with stale gen = %+v, want 1001", c.name, c.res)
		}
	}
	if len(*trashCalls) != 0 || popups != 0 || !dirEmpty(t, rootA, library.MediaDir) {
		t.Errorf("stale requests reached side effects: trash=%v popups=%d", *trashCalls, popups)
	}
	if got := readFile(t, filepath.Join(rootA, "notes", "三月.md")); !strings.Contains(got, "旧正文") {
		t.Errorf("old root note changed: %q", got)
	}
	if _, err := os.Stat(filepath.Join(rootA, "notes", "四月.md")); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("stale UpdateMeta created a renamed file: %v", err)
	}
	if files := noteFiles(t, rootB); len(files) != 0 {
		t.Errorf("stale requests wrote into the new root: %v", files)
	}
}

func TestOpenNoteMenuUsesExplicitPathAndRejectsMissingTarget(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "notes/a.md", "---\nid: dup\n---\na\n")
	writeNote(t, root, "notes/b.md", "---\nid: dup\n---\nb\n")
	s := startWith(t, root)
	list := listed(t, s)
	b := findNote(t, list, "notes/b.md")
	oldPopup, oldShow := popupNoteMenu, showInFolder
	t.Cleanup(func() { popupNoteMenu, showInFolder = oldPopup, oldShow })
	popups := 0
	shown := ""
	popupNoteMenu = func(menu *mygo.Menu, _ context.Context, _, _ int) {
		popups++
		items := menu.Items()
		items[3].Click(items[3], nil)
	}
	showInFolder = func(p string) { shown = p }

	res := s.OpenNoteMenu(context.Background(), NoteMenuInput{ID: b.ID, Path: b.Path, Gen: genOf(s)})
	if !res.OK || res.Data != "" {
		t.Fatalf("OpenNoteMenu(b target) = %+v, want ok with no action", res)
	}
	if popups != 1 || shown != filepath.Join(root, "notes", "b.md") {
		t.Errorf("popups=%d shown=%q, want the explicit b.md path", popups, shown)
	}

	popups = 0
	shown = ""
	res = s.OpenNoteMenu(context.Background(), NoteMenuInput{ID: b.ID, Path: "missing.md", Gen: genOf(s)})
	if res.OK || res.Code != 1001 || popups != 0 {
		t.Errorf("OpenNoteMenu(wrong path) = %+v popups=%d, want 1001 and no popup", res, popups)
	}
	if err := os.Remove(filepath.Join(root, "notes", "b.md")); err != nil {
		t.Fatal(err)
	}
	res = s.OpenNoteMenu(context.Background(), NoteMenuInput{ID: b.ID, Path: b.Path, Gen: genOf(s)})
	if res.OK || res.Code != 1001 || popups != 0 {
		t.Errorf("OpenNoteMenu(deleted target) = %+v popups=%d, want 1001", res, popups)
	}
}

func TestDeleteTargetsOneOfDuplicatePathsAndKeepsTheOther(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "notes/a.md", "---\nid: dup\n---\na\n")
	writeNote(t, root, "notes/b.md", "---\nid: dup\n---\nb\n")
	s := startWith(t, root)
	list := listed(t, s)
	a := findNote(t, list, "notes/a.md")
	b := findNote(t, list, "notes/b.md")
	trashed := stubTrash(t, moveTrash(t))

	res := s.Delete(refOf(s, a))
	if !res.OK {
		t.Fatalf("Delete(a target) = %+v", res)
	}
	if len(*trashed) != 1 || (*trashed)[0] != filepath.Join(root, "notes", "a.md") {
		t.Errorf("trash received %v, want only a.md", *trashed)
	}
	if _, err := os.Stat(filepath.Join(root, "notes", "a.md")); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("a.md still exists: %v", err)
	}
	if got := readFile(t, filepath.Join(root, "notes", "b.md")); got != "---\nid: dup\n---\nb\n" {
		t.Errorf("b.md changed: %q", got)
	}
	paths, seen := snapshotServiceIndex(s)
	if !slices.Equal(paths["dup"], []string{"notes/b.md"}) || len(seen) != 1 || seen["notes/b.md"].ID != "dup" {
		t.Errorf("index after deleting one duplicate: paths=%v seen=%v", paths, seen)
	}
	if got := listPaths(listed(t, s)); !slices.Equal(got, []string{"notes/b.md"}) {
		t.Errorf("List paths = %v, want notes/b.md", got)
	}
	if res := s.SaveBody(saveOf(s, b, "\n幸存改写\n")); !res.OK {
		t.Errorf("SaveBody(survivor) = %+v", res)
	}
	if res := s.Delete(refOf(s, a)); res.OK || res.Code != 1001 {
		t.Errorf("Delete(old target) = %+v, want 1001", res)
	}
}

func TestTargetInputFieldNamesOnTheWire(t *testing.T) {
	cases := []struct {
		name string
		in   any
		want string
	}{
		{"save", SaveInput{ID: "i", Path: "p.md", Body: "b", BaseMTime: 7, Gen: 3}, `{"id":"i","path":"p.md","body":"b","baseMtime":7,"gen":3}`},
		{"note ref", NoteRefInput{ID: "i", Path: "p.md", BaseMTime: 7, Gen: 3}, `{"id":"i","path":"p.md","baseMtime":7,"gen":3}`},
		{"image", ImageInput{ID: "i", Data: "d", Path: "p.md", BaseMTime: 7, Gen: 3}, `{"id":"i","data":"d","path":"p.md","baseMtime":7,"gen":3}`},
		{"note menu", NoteMenuInput{ID: "i", Path: "p.md", Gen: 3, X: 1, Y: 2}, `{"id":"i","path":"p.md","gen":3,"x":1,"y":2}`},
		{"meta", MetaInput{ID: "i", Path: "p.md", BaseMTime: 7, Gen: 3}, `{"id":"i","path":"p.md","baseMtime":7,"gen":3}`},
	}
	for _, c := range cases {
		b, err := json.Marshal(c.in, jsontext.EscapeForJS(true))
		if err != nil {
			t.Fatal(err)
		}
		if string(b) != c.want {
			t.Errorf("%s wire = %s, want %s", c.name, b, c.want)
		}
	}
}

func setupSharedCoverNotes(t *testing.T) (*Service, string, string, string, []byte, note.Note, note.Note) {
	t.Helper()
	root := t.TempDir()
	coverRel := library.CoversDir + "/shared-abcd1234.png"
	coverFull := filepath.Join(root, filepath.FromSlash(coverRel))
	coverData := coverPNG(t, 4, 4, true)
	if err := writeBytes(coverFull, coverData, 0o666); err != nil {
		t.Fatal(err)
	}
	header := "---\nid: shared\ncover: " + coverRel + "\n---\n"
	writeNote(t, root, "notes/a.md", header+"A 正文\n")
	writeNote(t, root, "notes/b.md", header+"B 正文\n")
	s := startWith(t, root)
	list := listed(t, s)
	a := findNote(t, list, "notes/a.md")
	b := findNote(t, list, "notes/b.md")
	if a.Cover != coverRel || b.Cover != coverRel {
		t.Fatalf("setup covers = %q/%q, want shared %q", a.Cover, b.Cover, coverRel)
	}
	return s, root, coverRel, coverFull, coverData, a, b
}

func TestSharedCoverDeleteKeepsCoverUntilLastCopy(t *testing.T) {
	s, root, coverRel, coverFull, coverData, a, b := setupSharedCoverNotes(t)
	trashCalls := stubTrash(t, moveTrash(t))
	aFull := filepath.Join(root, "notes", "a.md")
	bFull := filepath.Join(root, "notes", "b.md")

	res := s.Delete(refOf(s, a))
	if !res.OK {
		t.Fatalf("Delete(a) = %+v", res)
	}
	if len(*trashCalls) != 1 || (*trashCalls)[0] != aFull {
		t.Fatalf("trash after Delete(a) = %v, want only %s", *trashCalls, aFull)
	}
	if got, err := os.ReadFile(coverFull); err != nil || string(got) != string(coverData) {
		t.Fatalf("shared cover after Delete(a) = %q, %v; want untouched", got, err)
	}
	if got := readFile(t, bFull); !strings.Contains(got, "cover: "+coverRel) {
		t.Errorf("b lost its shared cover reference: %q", got)
	}
	paths, seen := snapshotServiceIndex(s)
	if !slices.Equal(paths["shared"], []string{"notes/b.md"}) || len(seen) != 1 || seen["notes/b.md"].Cover != coverRel {
		t.Errorf("index after Delete(a): paths=%v seen=%v, want only b with shared cover", paths, seen)
	}
	if notes := listed(t, s); len(notes) != 1 || notes[0].Cover != coverRel {
		t.Errorf("List after Delete(a) = %v, want b with shared cover", notes)
	}

	*trashCalls = nil
	res = s.Delete(refOf(s, b))
	if !res.OK {
		t.Fatalf("Delete(b) = %+v", res)
	}
	if len(*trashCalls) != 2 || (*trashCalls)[0] != coverFull || (*trashCalls)[1] != bFull {
		t.Errorf("trash after last Delete = %v, want shared cover then b.md", *trashCalls)
	}
	for _, p := range []string{coverFull, bFull} {
		if _, err := os.Stat(p); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("%s still exists after last Delete: %v", p, err)
		}
	}
	paths, seen = snapshotServiceIndex(s)
	if len(paths) != 0 || len(seen) != 0 {
		t.Errorf("index after last Delete: paths=%v seen=%v, want empty", paths, seen)
	}
}

func TestSharedCoverClearKeepsCoverUntilLastReference(t *testing.T) {
	s, root, coverRel, coverFull, coverData, a, _ := setupSharedCoverNotes(t)
	aFull := filepath.Join(root, "notes", "a.md")
	bFull := filepath.Join(root, "notes", "b.md")

	res := s.UpdateMeta(MetaInput{ID: a.ID, Path: a.Path, BaseMTime: a.MTime, Gen: genOf(s), Cover: &CoverInput{Data: ""}})
	if !res.OK {
		t.Fatalf("UpdateMeta(clear a) = %+v", res)
	}
	clearedA := res.Data.(note.Note)
	if clearedA.Cover != "" {
		t.Errorf("a cover after clear = %q, want empty", clearedA.Cover)
	}
	if got, err := os.ReadFile(coverFull); err != nil || string(got) != string(coverData) {
		t.Fatalf("shared cover after clearing a = %q, %v; want untouched", got, err)
	}
	if got := readFile(t, aFull); strings.Contains(got, "cover:") {
		t.Errorf("a still references cover on disk: %q", got)
	}
	if got := readFile(t, bFull); !strings.Contains(got, "cover: "+coverRel) {
		t.Errorf("b lost its shared cover reference: %q", got)
	}
	paths, seen := snapshotServiceIndex(s)
	if !slices.Equal(paths["shared"], []string{"notes/a.md", "notes/b.md"}) ||
		len(seen) != 2 || seen["notes/a.md"].Cover != "" || seen["notes/b.md"].Cover != coverRel {
		t.Errorf("index after clearing a: paths=%v seen=%v, want a cleared and b still referencing cover", paths, seen)
	}

	res = s.UpdateMeta(MetaInput{ID: seen["notes/b.md"].ID, Path: "notes/b.md", BaseMTime: seen["notes/b.md"].MTime, Gen: genOf(s), Cover: &CoverInput{Data: ""}})
	if !res.OK {
		t.Fatalf("UpdateMeta(clear b) = %+v", res)
	}
	clearedB := res.Data.(note.Note)
	if clearedB.Cover != "" {
		t.Errorf("b cover after clear = %q, want empty", clearedB.Cover)
	}
	if _, err := os.Stat(coverFull); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("shared cover still exists after last reference cleared: %v", err)
	}
	if got := readFile(t, bFull); strings.Contains(got, "cover:") {
		t.Errorf("b still references cover on disk: %q", got)
	}
	_, seen = snapshotServiceIndex(s)
	if seen["notes/a.md"].Cover != "" || seen["notes/b.md"].Cover != "" {
		t.Errorf("index covers after clearing both = %q/%q, want empty", seen["notes/a.md"].Cover, seen["notes/b.md"].Cover)
	}
}

func TestSharedCoverReplaceKeepsCoverUntilLastReference(t *testing.T) {
	s, root, coverRel, coverFull, coverData, a, _ := setupSharedCoverNotes(t)
	bFull := filepath.Join(root, "notes", "b.md")

	res := s.UpdateMeta(MetaInput{ID: a.ID, Path: a.Path, BaseMTime: a.MTime, Gen: genOf(s), Cover: &CoverInput{Data: b64(coverPNG(t, 6, 6, true))}})
	if !res.OK {
		t.Fatalf("UpdateMeta(replace a cover) = %+v", res)
	}
	replacedA := res.Data.(note.Note)
	if replacedA.Cover == "" || replacedA.Cover == coverRel {
		t.Fatalf("a cover after replace = %q, want a new cover", replacedA.Cover)
	}
	if got, err := os.ReadFile(coverFull); err != nil || string(got) != string(coverData) {
		t.Fatalf("shared cover after replacing a = %q, %v; want untouched", got, err)
	}
	newA := filepath.Join(root, filepath.FromSlash(replacedA.Cover))
	if info, err := os.Stat(newA); err != nil || info.Size() == 0 {
		t.Errorf("new cover for a missing: %v, %v", info, err)
	}
	if got := readFile(t, bFull); !strings.Contains(got, "cover: "+coverRel) {
		t.Errorf("b lost its shared cover reference: %q", got)
	}
	paths, seen := snapshotServiceIndex(s)
	if !slices.Equal(paths["shared"], []string{"notes/a.md", "notes/b.md"}) ||
		seen["notes/a.md"].Cover != replacedA.Cover || seen["notes/b.md"].Cover != coverRel {
		t.Errorf("index after replacing a: paths=%v seen=%v", paths, seen)
	}

	res = s.UpdateMeta(MetaInput{ID: seen["notes/b.md"].ID, Path: "notes/b.md", BaseMTime: seen["notes/b.md"].MTime, Gen: genOf(s), Cover: &CoverInput{Data: b64(coverPNG(t, 8, 8, true))}})
	if !res.OK {
		t.Fatalf("UpdateMeta(replace b cover) = %+v", res)
	}
	replacedB := res.Data.(note.Note)
	if replacedB.Cover == "" || replacedB.Cover == coverRel {
		t.Fatalf("b cover after replace = %q, want a new cover", replacedB.Cover)
	}
	if _, err := os.Stat(coverFull); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("shared cover still exists after last reference replaced: %v", err)
	}
	for _, rel := range []string{replacedA.Cover, replacedB.Cover} {
		if info, err := os.Stat(filepath.Join(root, filepath.FromSlash(rel))); err != nil || info.Size() == 0 {
			t.Errorf("new cover %s missing: %v, %v", rel, info, err)
		}
	}
	_, seen = snapshotServiceIndex(s)
	if seen["notes/a.md"].Cover != replacedA.Cover || seen["notes/b.md"].Cover != replacedB.Cover {
		t.Errorf("index covers after replacing both = %q/%q", seen["notes/a.md"].Cover, seen["notes/b.md"].Cover)
	}
}
