package service

import (
	"context"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/egoist/mygo"

	"tangzhi/internal/library"
	"tangzhi/internal/note"
)

func pathsSnapshot(s *Service) map[string][]string {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make(map[string][]string, len(s.paths))
	for k, v := range s.paths {
		out[k] = slices.Clone(v)
	}
	return out
}

// whileCaptured 在请求已捕获发起库根、正等 saveMu 时执行 during，再放行请求。
func whileCaptured(t *testing.T, s *Service, step string, fn func() Result, during func()) Result {
	t.Helper()
	oldSync := testSync
	t.Cleanup(func() { testSync = oldSync })
	captured := make(chan struct{})
	var once sync.Once
	testSync = func(at string) {
		if at == step {
			once.Do(func() { close(captured) })
		}
	}
	s.saveMu.Lock()
	unlocked := false
	defer func() {
		if !unlocked {
			s.saveMu.Unlock()
		}
	}()
	done := make(chan Result, 1)
	go func() { done <- fn() }()
	<-captured
	during()
	s.saveMu.Unlock()
	unlocked = true
	return <-done
}

func TestSaveBodyWaitingForRootSwitchRejectsTheOldLibraryRequest(t *testing.T) {
	s, rootA, n := setupSave(t)
	oldA, err := os.ReadFile(filepath.Join(rootA, "notes", "三月.md"))
	if err != nil {
		t.Fatal(err)
	}
	rootB := t.TempDir()
	writeNote(t, rootB, "notes/同ID.md", "---\nid: "+n.ID+"\n---\n新库正文\n")
	noteB := findNote(t, listed(t, s), "notes/三月.md")

	res := whileCaptured(t, s, "SaveBody:captured", func() Result {
		return s.SaveBody(saveOf(s, n, "\n旧库请求\n"))
	}, func() {
		s.setRoot(rootB)
		// 新库索引里也有同一个 id 的另一篇。
		s.mu.Lock()
		s.paths = map[string][]string{n.ID: {"notes/同ID.md"}}
		s.seen = map[string]note.Note{"notes/同ID.md": noteB}
		s.mu.Unlock()
	})
	if res.OK || res.Code != 1001 {
		t.Fatalf("SaveBody() = %+v, want 1001 for a stale-library request", res)
	}
	if got, _ := os.ReadFile(filepath.Join(rootA, "notes", "三月.md")); !slices.Equal(got, oldA) {
		t.Errorf("old library file changed: %q", got)
	}
	if got := readFile(t, filepath.Join(rootB, "notes", "同ID.md")); got != "---\nid: "+n.ID+"\n---\n新库正文\n" {
		t.Errorf("new library file changed: %q", got)
	}
	paths := pathsSnapshot(s)
	if !slices.Equal(paths[n.ID], []string{"notes/同ID.md"}) {
		t.Errorf("new library index was changed: %v", paths)
	}
}

func TestUpdateMetaWaitingForRootSwitchRejectsTheOldLibraryRequest(t *testing.T) {
	s, rootA, n := setupSave(t)
	oldA := readFile(t, filepath.Join(rootA, "notes", "三月.md"))
	rootB := t.TempDir()
	writeNote(t, rootB, "notes/同ID.md", "---\nid: "+n.ID+"\n---\n新库正文\n")
	title := "四月"

	res := whileCaptured(t, s, "UpdateMeta:captured", func() Result {
		return s.UpdateMeta(MetaInput{ID: n.ID, Path: n.Path, BaseMTime: n.MTime, Gen: genOf(s), Title: &title})
	}, func() {
		s.setRoot(rootB)
		noteB := noteFromTest(t, rootB, "notes/同ID.md", n.ID)
		s.mu.Lock()
		s.paths = map[string][]string{n.ID: {"notes/同ID.md"}}
		s.seen = map[string]note.Note{"notes/同ID.md": noteB}
		s.mu.Unlock()
	})
	if res.OK || res.Code != 1001 {
		t.Fatalf("UpdateMeta() = %+v, want 1001 for a stale-library request", res)
	}
	if got := readFile(t, filepath.Join(rootA, "notes", "三月.md")); got != oldA {
		t.Errorf("old library file changed: %q", got)
	}
	if _, err := os.Stat(filepath.Join(rootA, "notes", "四月.md")); !errors.Is(err, fs.ErrNotExist) {
		t.Errorf("the stale request created a renamed file: %v", err)
	}
	if got := readFile(t, filepath.Join(rootB, "notes", "同ID.md")); got != "---\nid: "+n.ID+"\n---\n新库正文\n" {
		t.Errorf("new library file changed: %q", got)
	}
	paths := pathsSnapshot(s)
	if !slices.Equal(paths[n.ID], []string{"notes/同ID.md"}) {
		t.Errorf("new library index was changed: %v", paths)
	}
}

func noteFromTest(t *testing.T, root, rel, id string) note.Note {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(root, filepath.FromSlash(rel)))
	if err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(filepath.Join(root, filepath.FromSlash(rel)))
	if err != nil {
		t.Fatal(err)
	}
	n := note.Parse(rel, data, info.ModTime())
	if n.ID != id {
		t.Fatalf("fixture id = %q, want %q", n.ID, id)
	}
	return n
}

func TestSaveBodyWaitingForExternalRenameOrDeleteDoesNotRecreateOldPath(t *testing.T) {
	for name, during := range map[string]func(root, old string) error{
		"rename": func(root, old string) error {
			return os.Rename(old, filepath.Join(root, "notes", "外部改名.md"))
		},
		"delete": func(root, old string) error { return os.Remove(old) },
	} {
		t.Run(name, func(t *testing.T) {
			s, root, n := setupSave(t)
			old := filepath.Join(root, "notes", "三月.md")
			before := readFile(t, old)
			res := whileCaptured(t, s, "SaveBody:captured", func() Result {
				return s.SaveBody(saveOf(s, n, "\n不该写\n"))
			}, func() {
				if err := during(root, old); err != nil {
					t.Fatal(err)
				}
			})
			if res.OK || res.Code != 1001 {
				t.Fatalf("SaveBody() = %+v, want 1001", res)
			}
			if _, err := os.Stat(old); !errors.Is(err, fs.ErrNotExist) {
				t.Errorf("a stale request recreated the old path: %v", err)
			}
			if name == "rename" {
				if got := readFile(t, filepath.Join(root, "notes", "外部改名.md")); got != before {
					t.Errorf("renamed external file changed: %q", got)
				}
			}
		})
	}
}

func TestUpdateMetaWaitingForExternalRenameOrDeleteDoesNotWriteStalePath(t *testing.T) {
	for name, during := range map[string]func(root, old string) error{
		"rename": func(root, old string) error { return os.Rename(old, filepath.Join(root, "notes", "外部改名.md")) },
		"delete": func(root, old string) error { return os.Remove(old) },
	} {
		t.Run(name, func(t *testing.T) {
			s, root, n := setupSave(t)
			old := filepath.Join(root, "notes", "三月.md")
			title := "四月"
			res := whileCaptured(t, s, "UpdateMeta:captured", func() Result {
				return s.UpdateMeta(MetaInput{ID: n.ID, Path: n.Path, BaseMTime: n.MTime, Gen: genOf(s), Title: &title})
			}, func() {
				if err := during(root, old); err != nil {
					t.Fatal(err)
				}
			})
			if res.OK || res.Code != 1001 {
				t.Fatalf("UpdateMeta() = %+v, want 1001", res)
			}
			if _, err := os.Stat(filepath.Join(root, "notes", "四月.md")); !errors.Is(err, fs.ErrNotExist) {
				t.Errorf("a stale request created notes/四月.md: %v", err)
			}
			if name == "rename" {
				if got := readFile(t, filepath.Join(root, "notes", "外部改名.md")); got == "" {
					t.Error("external renamed file lost its body")
				}
			}
		})
	}
}

func TestOpenNoteMenuDoesNotHoldTheWriteLockAndRechecksPath(t *testing.T) {
	t.Run("save during menu completes", func(t *testing.T) {
		s, root, n := setupSave(t)
		oldPopup, oldShow := popupNoteMenu, showInFolder
		t.Cleanup(func() { popupNoteMenu, showInFolder = oldPopup, oldShow })
		var saveRes Result
		popupNoteMenu = func(menu *mygo.Menu, _ context.Context, _, _ int) {
			// 菜单等待用户期间不能持着 saveMu，否则保存会被卡住。
			saveRes = s.SaveBody(SaveInput{ID: n.ID, Path: n.Path, Body: "\n菜单期间保存\n", BaseMTime: mustFindMTime(t, s, n.ID), Gen: genOf(s)})
			menu.Items()[0].Click(menu.Items()[0], nil)
		}
		showInFolder = func(string) {}
		_ = root
		res := s.OpenNoteMenu(context.Background(), NoteMenuInput{ID: n.ID, Path: n.Path, Gen: genOf(s)})
		if !res.OK || res.Data != "edit" {
			t.Fatalf("OpenNoteMenu() = %+v, want edit", res)
		}
		if !saveRes.OK {
			t.Fatalf("SaveBody() during open menu = %+v, want ok", saveRes)
		}
	})

	t.Run("root switch during menu invalidates the old target", func(t *testing.T) {
		rootA := t.TempDir()
		writeNote(t, rootA, "notes/三月.md", fullNote)
		s := startWith(t, rootA)
		listed(t, s)
		n := findNote(t, listed(t, s), "notes/三月.md")
		rootB := t.TempDir()
		writeNote(t, rootB, "notes/新库.md", "---\nid: 7f3a2c\ncreated: 2026-12-01T09:00:00Z\nupdated: 2026-12-11T14:20:00Z\n---\n新\n")

		oldPopup, oldShow := popupNoteMenu, showInFolder
		t.Cleanup(func() { popupNoteMenu, showInFolder = oldPopup, oldShow })
		var shown string
		showInFolder = func(p string) { shown = p }
		popupNoteMenu = func(menu *mygo.Menu, _ context.Context, _, _ int) {
			s.setRoot(rootB)
			noteB := noteFromTest(t, rootB, "notes/新库.md", n.ID)
			s.mu.Lock()
			s.paths = map[string][]string{n.ID: {"notes/新库.md"}}
			s.seen = map[string]note.Note{"notes/新库.md": noteB}
			s.mu.Unlock()
			items := menu.Items()
			items[3].Click(items[3], nil)
		}
		res := s.OpenNoteMenu(context.Background(), NoteMenuInput{ID: n.ID, Path: n.Path, Gen: genOf(s)})
		if !res.OK || res.Data != "" {
			t.Fatalf("OpenNoteMenu() = %+v, want ok with no page action", res)
		}
		if shown != "" {
			t.Errorf("showInFolder got %q, want no action for an old-library menu", shown)
		}
	})
}

func TestCreateRetriesNameWhenExternalFileAppearsAfterTakenIn(t *testing.T) {
	root := t.TempDir()
	s := startWith(t, root)
	title := "待办"
	oldSync := testSync
	t.Cleanup(func() { testSync = oldSync })
	calls := 0
	testSync = func(step string) {
		if step != "writeNew:before-place:Created" {
			return
		}
		calls++
		if calls == 1 {
			writeNote(t, root, "待办.md", "外部同名 1\n")
		}
		if calls == 2 {
			writeNote(t, root, "待办 (2).md", "外部同名 2\n")
		}
	}
	note := mustCreate(t, s, MetaInput{Title: &title})
	if note.Path != "待办 (3).md" {
		t.Fatalf("Create() path = %q, want 待办 (3).md", note.Path)
	}
	if got := readFile(t, filepath.Join(root, "待办.md")); got != "外部同名 1\n" {
		t.Errorf("first external file = %q", got)
	}
	if got := readFile(t, filepath.Join(root, "待办 (2).md")); got != "外部同名 2\n" {
		t.Errorf("second external file = %q", got)
	}
	if paths := pathsSnapshot(s); !slices.Equal(paths[note.ID], []string{"待办 (3).md"}) {
		t.Errorf("index = %v", paths)
	}
	assertDirsEmpty(t, root, library.StagedDir, library.JournalDir)
}

func TestCreateRetriesCaseInsensitiveCollision(t *testing.T) {
	root := t.TempDir()
	s := startWith(t, root)
	title := "April"
	oldSync := testSync
	t.Cleanup(func() { testSync = oldSync })
	once := false
	testSync = func(step string) {
		if step == "writeNew:before-place:Created" && !once {
			once = true
			writeNote(t, root, "APRIL.md", "大小写占用\n")
		}
	}
	note := mustCreate(t, s, MetaInput{Title: &title})
	if !strings.EqualFold(note.Path, "april (2).md") {
		t.Errorf("Create() path = %q, want the next case-folded name", note.Path)
	}
	if got := readFile(t, filepath.Join(root, "APRIL.md")); got != "大小写占用\n" {
		t.Errorf("external case-insensitive file changed: %q", got)
	}
}

func TestDuplicateRetriesAfterExternalNameAndKeepsSourceCover(t *testing.T) {
	root := t.TempDir()
	source := "---\nid: 7f3a2c\ncover: covers/7f3a2c.png\ncreated: 2026-12-01T09:00:00Z\nupdated: 2026-12-11T14:20:00Z\ntags: [日记]\n---\n\n旧正文\n"
	writeNote(t, root, "notes/三月.md", source)
	prev := coverPNG(t, 4, 4, true)
	if err := os.MkdirAll(filepath.Join(root, "covers"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "covers", "7f3a2c.png"), prev, 0o666); err != nil {
		t.Fatal(err)
	}
	s := startWith(t, root)
	src := findNote(t, listed(t, s), "notes/三月.md")
	srcBefore := readFile(t, filepath.Join(root, "notes", "三月.md"))
	coverBefore, err := os.ReadFile(filepath.Join(root, "covers", "7f3a2c.png"))
	if err != nil {
		t.Fatal(err)
	}
	events := captureWatch(s)

	oldSync := testSync
	t.Cleanup(func() { testSync = oldSync })
	once := false
	testSync = func(step string) {
		if step == "writeNew:before-place:Duplicated" && !once {
			once = true
			writeNote(t, root, "notes/三月 (2).md", "外部副本\n")
		}
	}
	dup := mustDuplicate(t, s, src)
	if dup.Path != "notes/三月 (3).md" {
		t.Fatalf("Duplicate() path = %q, want notes/三月 (3).md", dup.Path)
	}
	if got := readFile(t, filepath.Join(root, "notes", "三月 (2).md")); got != "外部副本\n" {
		t.Errorf("external same-name file changed: %q", got)
	}
	if got := readFile(t, filepath.Join(root, "notes", "三月.md")); got != srcBefore {
		// fullNote was only rewritten with the cover path; capture current srcBefore already.
		t.Errorf("source note changed: %q", got)
	}
	if after, _ := os.ReadFile(filepath.Join(root, "covers", "7f3a2c.png")); !slices.Equal(after, coverBefore) {
		t.Error("source cover changed")
	}
	if dup.Cover == "" || dup.Cover == src.Cover {
		t.Errorf("dup cover = %q, want its own cover file", dup.Cover)
	}
	if _, err := os.Stat(filepath.Join(root, filepath.FromSlash(dup.Cover))); err != nil {
		t.Errorf("copy cover missing: %v", err)
	}
	// 自己的写不产生外部事件；冲突时外部放进去的 三月 (2).md 是真实外部新增。
	s.pollWatch()
	for _, ev := range *events {
		if ev.Note != nil && (ev.Note.ID == dup.ID || ev.Note.ID == src.ID || ev.Note.Path == dup.Path) {
			t.Errorf("Duplicate own write produced an external event: %+v", ev)
		}
	}
}

func TestDuplicateRechecksSourceBeforeRetry(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "notes/三月.md", fullNote)
	s := startWith(t, root)
	src := findNote(t, listed(t, s), "notes/三月.md")
	oldSync := testSync
	t.Cleanup(func() { testSync = oldSync })
	once := false
	testSync = func(step string) {
		if step == "writeNew:before-place:Duplicated" && !once {
			once = true
			writeNote(t, root, "notes/三月 (2).md", "外部占位\n")
			// 源文件在重试前被外部改写。
			writeNote(t, root, "notes/三月.md", "---\nid: 7f3a2c\n---\n被外部改了\n")
		}
	}
	res := s.Duplicate(refOf(s, src))
	if res.OK || res.Code != 2004 {
		t.Fatalf("Duplicate() = %+v, want 2004 after the source changed before retry", res)
	}
	if got := readFile(t, filepath.Join(root, "notes", "三月 (2).md")); got != "外部占位\n" {
		t.Errorf("external target changed: %q", got)
	}
	if got := readFile(t, filepath.Join(root, "notes", "三月.md")); !strings.Contains(got, "被外部改了") {
		t.Errorf("external source change lost: %q", got)
	}
	if _, err := os.Stat(filepath.Join(root, "notes", "三月 (3).md")); !errors.Is(err, fs.ErrNotExist) {
		t.Errorf("failed duplicate published a new path: %v", err)
	}
	assertDirsEmpty(t, root, library.StagedDir, library.JournalDir)
}

func TestUpdateMetaRetriesRenameAndKeepsSourceOnExternalCollision(t *testing.T) {
	s, root, n := setupSave(t)
	writeNote(t, root, "covers/7f3a2c.webp", "原封面内容")
	oldSync := testSync
	t.Cleanup(func() { testSync = oldSync })
	once := false
	testSync = func(step string) {
		if step == "updateMeta:before-commit" && !once {
			once = true
			writeNote(t, root, "notes/四月.md", "外部同名文件\n")
		}
	}
	title := "四月"
	got := mustUpdateMeta(t, s, MetaInput{ID: n.ID, Path: n.Path, BaseMTime: n.MTime, Gen: genOf(s), Title: &title})
	if got.Path != "notes/四月 (2).md" {
		t.Fatalf("UpdateMeta() path = %q, want notes/四月 (2).md", got.Path)
	}
	if readFile(t, filepath.Join(root, "notes", "四月.md")) != "外部同名文件\n" {
		t.Error("external same-name file changed")
	}
	if _, err := os.Stat(filepath.Join(root, "notes", "三月.md")); !errors.Is(err, fs.ErrNotExist) {
		t.Errorf("old source file still exists: %v", err)
	}
	if got := readFile(t, filepath.Join(root, filepath.FromSlash(got.Path))); !strings.Contains(got, "旧正文") || !strings.Contains(got, "id: 7f3a2c") {
		t.Errorf("renamed note content lost: %q", got)
	}
	if got := readFile(t, filepath.Join(root, "covers", "7f3a2c.webp")); got != "原封面内容" {
		t.Errorf("source cover changed: %q", got)
	}
	if paths := pathsSnapshot(s); !slices.Equal(paths[n.ID], []string{"notes/四月 (2).md"}) {
		t.Errorf("index = %v", paths)
	}
	// 之后还能继续保存到新路径。
	saved := s.SaveBody(SaveInput{ID: n.ID, Path: got.Path, Body: "\n改名后保存\n", BaseMTime: got.MTime, Gen: genOf(s)})
	if !saved.OK {
		t.Fatalf("SaveBody() after retried rename = %+v", saved)
	}
	assertDirsEmpty(t, root, library.StagedDir, library.JournalDir)
}

func TestUpdateMetaRetriesRenameWithCoverChangeWithoutLosingOldCover(t *testing.T) {
	s, root, n := setupSave(t)
	writeNote(t, root, "covers/7f3a2c.webp", "旧封面")
	oldSync := testSync
	t.Cleanup(func() { testSync = oldSync })
	once := false
	testSync = func(step string) {
		if step == "updateMeta:before-commit" && !once {
			once = true
			writeNote(t, root, "notes/四月.md", "外部同名文件\n")
		}
	}
	title := "四月"
	got := mustUpdateMeta(t, s, MetaInput{ID: n.ID, Path: n.Path, BaseMTime: n.MTime, Gen: genOf(s), Title: &title, Cover: &CoverInput{Data: b64(coverPNG(t, 8, 8, true))}})
	if got.Path != "notes/四月 (2).md" || got.Cover == "" || got.Cover == "covers/7f3a2c.webp" {
		t.Fatalf("got = %+v, want renamed path with a fresh cover", got)
	}
	if readFile(t, filepath.Join(root, "notes", "四月.md")) != "外部同名文件\n" {
		t.Error("external same-name file changed")
	}
	if _, err := os.Stat(filepath.Join(root, filepath.FromSlash(got.Cover))); err != nil {
		t.Errorf("new cover missing: %v", err)
	}
	if _, err := os.Stat(filepath.Join(root, "covers", "7f3a2c.webp")); !errors.Is(err, fs.ErrNotExist) {
		t.Errorf("old cover should be removed after success: %v", err)
	}
	assertDirsEmpty(t, root, library.StagedDir, library.JournalDir)
}

func TestUpdateMetaRechecksSourceBeforeRetry(t *testing.T) {
	s, root, n := setupSave(t)
	oldSync := testSync
	t.Cleanup(func() { testSync = oldSync })
	once := false
	testSync = func(step string) {
		if step == "updateMeta:before-commit" && !once {
			once = true
			writeNote(t, root, "notes/四月.md", "外部同名文件\n")
			writeNote(t, root, "notes/三月.md", "---\nid: 7f3a2c\ncover: covers/7f3a2c.webp\ntags: [日记, 家里]\n---\n\n外部改了源文件\n")
		}
	}
	title := "四月"
	res := s.UpdateMeta(MetaInput{ID: n.ID, Path: n.Path, BaseMTime: n.MTime, Gen: genOf(s), Title: &title})
	if res.OK || res.Code != 2004 {
		t.Fatalf("UpdateMeta() = %+v, want 2004 when the source changed before retry", res)
	}
	if readFile(t, filepath.Join(root, "notes", "四月.md")) != "外部同名文件\n" {
		t.Error("external target changed")
	}
	if got := readFile(t, filepath.Join(root, "notes", "三月.md")); !strings.Contains(got, "外部改了源文件") {
		t.Errorf("external source change lost: %q", got)
	}
	if _, err := os.Stat(filepath.Join(root, "notes", "四月 (2).md")); !errors.Is(err, fs.ErrNotExist) {
		t.Errorf("failed update published a new path: %v", err)
	}
	assertDirsEmpty(t, root, library.StagedDir, library.JournalDir)
}

// 重试前重读源文件失败时，不存在保留 1001、读取失败保留 2003，不能都降级成外部变更 2004。
func TestUpdateMetaRetryPreservesSourceMissingAndReadFailure(t *testing.T) {
	for _, tc := range []struct {
		name     string
		breakSrc func(t *testing.T, path string)
		wantCode int
	}{
		{"missing", func(t *testing.T, path string) {
			if err := os.Remove(path); err != nil {
				t.Fatal(err)
			}
		}, 1001},
		{"read-failure", func(t *testing.T, path string) {
			if err := os.Remove(path); err != nil {
				t.Fatal(err)
			}
			if err := os.MkdirAll(filepath.Join(path, "blocker"), 0o755); err != nil {
				t.Fatal(err)
			}
		}, 2003},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, root, n := setupSave(t)
			pathsBefore, seenBefore := snapshotServiceIndex(s)
			oldSync := testSync
			t.Cleanup(func() { testSync = oldSync })
			once := false
			testSync = func(step string) {
				if step != "updateMeta:before-commit" || once {
					return
				}
				once = true
				writeNote(t, root, "notes/四月.md", "外部同名文件\n")
				tc.breakSrc(t, filepath.Join(root, "notes", "三月.md"))
			}
			title := "四月"
			res := s.UpdateMeta(MetaInput{ID: n.ID, Path: n.Path, BaseMTime: n.MTime, Gen: genOf(s), Title: &title})
			if res.OK || res.Code != tc.wantCode || res.Op != "UpdateMeta" {
				t.Fatalf("UpdateMeta() = %+v, want %d from UpdateMeta", res, tc.wantCode)
			}
			if got := readFile(t, filepath.Join(root, "notes", "四月.md")); got != "外部同名文件\n" {
				t.Errorf("external target changed: %q", got)
			}
			if _, err := os.Stat(filepath.Join(root, "notes", "四月 (2).md")); !errors.Is(err, fs.ErrNotExist) {
				t.Errorf("failed retry published a new path: %v", err)
			}
			assertServiceIndexUnchanged(t, s, pathsBefore, seenBefore)
			assertDirsEmpty(t, root, library.StagedDir, library.JournalDir)
		})
	}
}

// Duplicate 名字冲突后重读源文件失败：同样保留未找到/读取失败码，外部同名文件与索引都不动。
func TestDuplicateRetryPreservesSourceMissingAndReadFailure(t *testing.T) {
	for _, tc := range []struct {
		name     string
		breakSrc func(t *testing.T, path string)
		wantCode int
	}{
		{"missing", func(t *testing.T, path string) {
			if err := os.Remove(path); err != nil {
				t.Fatal(err)
			}
		}, 1001},
		{"read-failure", func(t *testing.T, path string) {
			if err := os.Remove(path); err != nil {
				t.Fatal(err)
			}
			if err := os.MkdirAll(filepath.Join(path, "blocker"), 0o755); err != nil {
				t.Fatal(err)
			}
		}, 2003},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root := t.TempDir()
			writeNote(t, root, "notes/三月.md", fullNote)
			s := startWith(t, root)
			src := findNote(t, listed(t, s), "notes/三月.md")
			pathsBefore, seenBefore := snapshotServiceIndex(s)
			oldSync := testSync
			t.Cleanup(func() { testSync = oldSync })
			once := false
			testSync = func(step string) {
				if step != "writeNew:before-place:Duplicated" || once {
					return
				}
				once = true
				writeNote(t, root, "notes/三月 (2).md", "外部同名\n")
				tc.breakSrc(t, filepath.Join(root, "notes", "三月.md"))
			}
			res := s.Duplicate(refOf(s, src))
			if res.OK || res.Code != tc.wantCode || res.Op != "Duplicate" {
				t.Fatalf("Duplicate() = %+v, want %d from Duplicate", res, tc.wantCode)
			}
			if got := readFile(t, filepath.Join(root, "notes", "三月 (2).md")); got != "外部同名\n" {
				t.Errorf("external same-name file changed: %q", got)
			}
			if _, err := os.Stat(filepath.Join(root, "notes", "三月 (3).md")); !errors.Is(err, fs.ErrNotExist) {
				t.Errorf("failed retry published a duplicate: %v", err)
			}
			assertServiceIndexUnchanged(t, s, pathsBefore, seenBefore)
			assertDirsEmpty(t, root, library.StagedDir, library.JournalDir)
		})
	}
}

func TestCreateWithCoverRetriesAfterExternalName(t *testing.T) {
	root := t.TempDir()
	s := startWith(t, root)
	title := "带封面"
	oldSync := testSync
	t.Cleanup(func() { testSync = oldSync })
	once := false
	testSync = func(step string) {
		if step == "writeNew:before-place:Created" && !once {
			once = true
			writeNote(t, root, "带封面.md", "外部同名\n")
		}
	}
	got := mustCreate(t, s, MetaInput{Title: &title, Cover: &CoverInput{Data: b64(coverPNG(t, 8, 8, true))}})
	if got.Path != "带封面 (2).md" || got.Cover == "" {
		t.Fatalf("got = %+v, want renamed note with cover", got)
	}
	if readFile(t, filepath.Join(root, "带封面.md")) != "外部同名\n" {
		t.Error("external file changed")
	}
	if _, err := os.Stat(filepath.Join(root, filepath.FromSlash(got.Cover))); err != nil {
		t.Errorf("cover missing: %v", err)
	}
	// covers 里只能有这一张封面（冲突重试不能留孤儿）。
	if ents, _ := os.ReadDir(filepath.Join(root, filepath.FromSlash(library.CoversDir))); len(ents) != 1 {
		t.Errorf("covers files = %v, want only the final cover", ents)
	}
	assertDirsEmpty(t, root, library.StagedDir, library.JournalDir)
}
