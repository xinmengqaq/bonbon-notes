package service

import (
	"bytes"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"tangzhi/internal/library"
)

func TestCopyItemsCopiesNotesAndFolders(t *testing.T) {
	root := t.TempDir()
	coverA := coverPNG(t, 4, 4, true)
	coverB := coverPNG(t, 6, 6, true)
	writeBytes(filepath.Join(root, filepath.FromSlash(library.CoversDir), "p1.png"), coverA, 0o666)
	writeBytes(filepath.Join(root, filepath.FromSlash(library.CoversDir), "src1.png"), coverB, 0o666)
	writeNote(t, root, "work/proj/req.md", "---\nid: p1\ncover: "+library.CoversDir+"/p1.png\ntags: [pt]\n---\n![in](pics/p.png)\n![out](../shared/s.png)\n")
	writeBytes(filepath.Join(root, "work", "proj", "pics", "p.png"), []byte("p-bytes"), 0o666)
	writeBytes(filepath.Join(root, "work", "proj", "sub", "data.txt"), []byte("data"), 0o666)
	writeBytes(filepath.Join(root, "work", "shared", "s.png"), []byte("shared"), 0o666)
	writeNote(t, root, "work/note.md", "---\nid: src1\ncover: "+library.CoversDir+"/src1.png\ntags: [t1]\n---\n![a](pics/a.png)\n")
	writeBytes(filepath.Join(root, "work", "pics", "a.png"), []byte("a-bytes"), 0o666)
	writeNote(t, root, "dest/proj/keep.txt", "existing")
	s := startWith(t, root)
	list := listed(t, s)
	srcNote := findNote(t, list, "work/note.md")
	events := captureWatch(s)
	srcReq := readFile(t, filepath.Join(root, "work", "proj", "req.md"))
	srcNoteDisk := readFile(t, filepath.Join(root, "work", "note.md"))

	res := s.CopyItems(copyOf(s, "dest", folderItem("work/proj"), noteItem(srcNote)))
	if !res.OK || res.Op != "" {
		t.Fatalf("CopyItems() = %+v, want ok", res)
	}
	data := res.Data.(CopyItemsData)
	if len(data.Folders) != 1 || data.Folders[0].From != "work/proj" || data.Folders[0].To != "dest/proj (2)" {
		t.Fatalf("folders = %+v, want work/proj -> dest/proj (2)", data.Folders)
	}
	if len(data.Notes) != 2 {
		t.Fatalf("notes = %d, want 2", len(data.Notes))
	}
	byPath := map[string]int{}
	for i, n := range data.Notes {
		byPath[n.Path] = i
	}
	inner := data.Notes[byPath["dest/proj (2)/req.md"]]
	top := data.Notes[byPath["dest/note.md"]]

	if inner.Title != "req" || !slices.Equal(inner.Tags, []string{"pt"}) {
		t.Errorf("inner copy = %+v, want copied tags", inner)
	}
	if inner.Cover == "" || inner.Cover == library.CoversDir+"/p1.png" || !coverRelPattern(".png").MatchString(inner.Cover) {
		t.Errorf("inner cover = %q, want independent cover", inner.Cover)
	} else if got, err := os.ReadFile(filepath.Join(root, filepath.FromSlash(inner.Cover))); err != nil || !bytes.Equal(got, coverA) {
		t.Errorf("inner cover bytes = %q, %v; want source cover bytes", got, err)
	}
	if inner.Body != "![in](pics/p.png)\n![out](../../work/shared/s.png)\n" {
		t.Errorf("inner body = %q", inner.Body)
	}
	innerFull := filepath.Join(root, "dest", "proj (2)", "req.md")
	if info, err := os.Stat(innerFull); err != nil {
		t.Errorf("inner copy file missing: %v", err)
	} else if inner.MTime != info.ModTime().UnixMilli() {
		t.Errorf("inner mtime = %d, want disk %d", inner.MTime, info.ModTime().UnixMilli())
	}
	for _, rel := range []string{"dest/proj (2)/req.md", "dest/note.md"} {
		if content := readFile(t, filepath.Join(root, filepath.FromSlash(rel))); strings.Contains(content, "created:") || strings.Contains(content, "updated:") {
			t.Errorf("copy %s wrote legacy time fields:\n%s", rel, content)
		}
	}

	if top.Title != "note" || !slices.Equal(top.Tags, []string{"t1"}) {
		t.Errorf("top copy = %+v, want copied tags", top)
	}
	if top.Cover == "" || top.Cover == library.CoversDir+"/src1.png" || !coverRelPattern(".png").MatchString(top.Cover) {
		t.Errorf("top cover = %q, want independent cover", top.Cover)
	} else if got, err := os.ReadFile(filepath.Join(root, filepath.FromSlash(top.Cover))); err != nil || !bytes.Equal(got, coverB) {
		t.Errorf("top cover bytes = %q, %v; want source cover bytes", got, err)
	}
	if top.Body != "![a](../work/pics/a.png)\n" {
		t.Errorf("top body = %q", top.Body)
	}

	for _, want := range []struct {
		rel  string
		data string
	}{
		{rel: "dest/proj (2)/pics/p.png", data: "p-bytes"},
		{rel: "dest/proj (2)/sub/data.txt", data: "data"},
	} {
		got, err := os.ReadFile(filepath.Join(root, filepath.FromSlash(want.rel)))
		if err != nil {
			t.Errorf("copied resource %s missing: %v", want.rel, err)
		} else if string(got) != want.data {
			t.Errorf("copied resource %s = %q, want %q", want.rel, got, want.data)
		}
	}
	if readFile(t, filepath.Join(root, "work", "proj", "req.md")) != srcReq || readFile(t, filepath.Join(root, "work", "note.md")) != srcNoteDisk {
		t.Error("copy changed source notes")
	}
	if readFile(t, filepath.Join(root, "dest", "proj", "keep.txt")) != "existing" {
		t.Error("copy changed existing dest/proj")
	}
	seen := snapshotServiceIndex(s)
	for _, p := range []string{"dest/proj (2)/req.md", "dest/note.md", "work/proj/req.md", "work/note.md"} {
		if _, ok := seen[p]; !ok {
			t.Errorf("index missing %s after copy: %v", p, seen)
		}
	}
	if len(seen) != 4 {
		t.Errorf("index after copy has %d entries, want 4: %v", len(seen), seen)
	}
	assertDirsEmpty(t, root, library.StagedDir, library.JournalDir)
	s.pollWatch()
	for _, ev := range *events {
		if ev.Note != nil && (ev.Note.Path == inner.Path || ev.Note.Path == top.Path) {
			t.Errorf("own copy emitted event: %+v", ev)
		}
	}

	// 再复制同名笔记与文件夹：自动加序号且源不变。
	reload := listed(t, s)
	srcAgain := findNote(t, reload, "work/note.md")
	again := s.CopyItems(copyOf(s, "dest", noteItem(srcAgain), folderItem("work/proj")))
	if !again.OK {
		t.Fatalf("CopyItems(again) = %+v", again)
	}
	againData := again.Data.(CopyItemsData)
	if len(againData.Notes) != 2 {
		t.Fatalf("again notes = %+v", againData.Notes)
	}
	againPaths := []string{againData.Notes[0].Path, againData.Notes[1].Path}
	if !slices.Contains(againPaths, "dest/note (2).md") || !slices.Contains(againPaths, "dest/proj (3)/req.md") {
		t.Errorf("again note paths = %v, want dest/note (2).md and dest/proj (3)/req.md", againPaths)
	}
	if len(againData.Folders) != 1 || againData.Folders[0].To != "dest/proj (3)" {
		t.Errorf("again folder = %+v, want dest/proj (3)", againData.Folders)
	}

	// 复制到同父目录自动编号，源目录不动。
	sameParent := s.CopyItems(copyOf(s, "work", folderItem("work/proj")))
	if !sameParent.OK {
		t.Fatalf("CopyItems(same parent) = %+v", sameParent)
	}
	if got := sameParent.Data.(CopyItemsData).Folders[0].To; got != "work/proj (2)" {
		t.Errorf("copy folder into same parent = %q, want work/proj (2)", got)
	}
	if _, err := os.Stat(filepath.Join(root, "work", "proj")); err != nil {
		t.Errorf("source folder disappeared: %v", err)
	}
}

func TestCopyItemsRejectsUnsafeTargetsObjectsAndReferences(t *testing.T) {
	t.Run("blocked reference and unsafe folder", func(t *testing.T) {
		root := t.TempDir()
		writeNote(t, root, "escape.md", "![x](../outside.png)\n")
		writeNote(t, root, "work/folder/a.md", "---\nid: a1\n---\n正文\n")
		mkdirIn(t, root, "dest")
		s := startWith(t, root)
		list := listed(t, s)
		escape := findNote(t, list, "escape.md")
		res := s.CopyItems(copyOf(s, "dest", noteItem(escape)))
		if res.OK || res.Code != 1007 || res.Detail != "escape.md" {
			t.Fatalf("CopyItems(escape) = %+v, want 1007 detail escape.md", res)
		}
		pre := precheckData(t, s, precheckOf(s, "copy", "dest", noteItem(escape)))
		if len(pre.Items) != 1 || !slices.Equal(pre.Items[0].Unresolved, []string{"escape.md"}) {
			t.Errorf("copy precheck = %+v, want unresolved escape.md", pre)
		}
		if _, err := os.Stat(filepath.Join(root, "dest", "escape.md")); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("blocked copy published target: %v", err)
		}

		outside := t.TempDir()
		junction := filepath.Join(root, "work", "folder", "link")
		if err := exec.Command("cmd", "/c", "mklink", "/J", junction, outside).Run(); err != nil {
			t.Skipf("cannot create junction: %v", err)
		}
		t.Cleanup(func() { _ = os.Remove(junction) })
		listed(t, s)
		res = s.CopyItems(copyOf(s, "dest", folderItem("work/folder")))
		if res.OK || res.Code != 1006 || res.Detail != "work/folder" {
			t.Fatalf("CopyItems(junction folder) = %+v, want 1006 detail work/folder", res)
		}
	})

	t.Run("self descendant app and missing dest", func(t *testing.T) {
		root := t.TempDir()
		writeNote(t, root, "work/proj/a.md", "---\nid: a1\n---\n正文\n")
		mkdirIn(t, root, "dest")
		s := startWith(t, root)
		listed(t, s)
		for name, in := range map[string]CopyItemsInput{
			"self":       {Gen: genOf(s), Dest: "work/proj", Items: []ItemTarget{folderItem("work/proj")}},
			"descendant": {Gen: genOf(s), Dest: "work/proj/sub", Items: []ItemTarget{folderItem("work/proj")}},
			"app":        {Gen: genOf(s), Dest: ".bonbon-notes", Items: []ItemTarget{folderItem("work/proj")}},
			"missing":    {Gen: genOf(s), Dest: "missing", Items: []ItemTarget{folderItem("work/proj")}},
		} {
			res := s.CopyItems(in)
			if res.OK || res.Code != 1001 {
				t.Errorf("%s: CopyItems() = %+v, want 1001", name, res)
			}
		}
	})
}

func TestCopyItemsConcurrentConflictReportsActualTarget(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "a.md", "---\nid: s1\n---\n第一条\n")
	writeNote(t, root, "b.md", "---\nid: s2\n---\n第二条\n")
	mkdirIn(t, root, "dest")
	s := startWith(t, root)
	list := listed(t, s)
	oldSync := testSync
	t.Cleanup(func() { testSync = oldSync })
	fired := false
	testSync = func(step string) {
		if step != "CopyItems:before-commit" || fired {
			return
		}
		fired = true
		writeBytes(filepath.Join(root, "dest", "b.md"), []byte("外部占位"), 0o666)
	}
	res := s.CopyItems(copyOf(s, "dest", noteItem(findNote(t, list, "a.md")), noteItem(findNote(t, list, "b.md"))))
	if !fired {
		t.Fatal("sync point CopyItems:before-commit was not hit")
	}
	if res.OK || res.Code != 1005 || res.Detail != "dest/b.md" {
		t.Fatalf("CopyItems(late conflict) = %+v, want 1005 detail dest/b.md", res)
	}
	if _, err := os.Stat(filepath.Join(root, "dest", "a.md")); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("earlier target was left behind: %v", err)
	}
	if got := readFile(t, filepath.Join(root, "dest", "b.md")); got != "外部占位" {
		t.Errorf("external conflict target changed: %q", got)
	}
	if !dirEmpty(t, root, library.StagedDir) {
		t.Error("failed copy left staged files")
	}
	assertDirsEmpty(t, root, library.JournalDir)
}

func TestCopyItemsRejectsConflictingDuplicateFolderFingerprints(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "work/proj/a.txt", "folder")
	mkdirIn(t, root, "dest")
	s := startWith(t, root)
	listed(t, s)
	events := captureWatch(s)
	fp := folderPrint(s, "work/proj")
	seenBefore := snapshotServiceIndex(s)

	for name, items := range map[string][]ItemTarget{
		"empty then stale": {
			{Kind: "folder", Path: "work/proj"},
			{Kind: "folder", Path: "work/proj", Fingerprint: fp + "-stale"},
		},
		"correct then stale": {
			{Kind: "folder", Path: "work/proj", Fingerprint: fp},
			{Kind: "folder", Path: "work/proj", Fingerprint: fp + "-stale"},
		},
	} {
		res := s.CopyItems(copyOf(s, "dest", items...))
		if res.OK || res.Code != 1001 || res.Op != "CopyItems" {
			t.Errorf("%s: CopyItems() = %+v, want 1001", name, res)
		}
		if _, err := os.Stat(filepath.Join(root, "dest", "proj")); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("%s: copied folder exists despite conflict: %v", name, err)
		}
		if got := readFile(t, filepath.Join(root, "work", "proj", "a.txt")); got != "folder" {
			t.Errorf("%s: source changed: %q", name, got)
		}
		assertServiceIndexUnchanged(t, s, seenBefore)
		assertDirsEmpty(t, root, library.StagedDir, library.JournalDir)
	}
	s.pollWatch()
	if len(*events) != 0 {
		t.Errorf("rejected copy emitted events: %+v", *events)
	}
}

func TestCopyItemsRollbackPreservesChangedOrUndeletablePublishedFolder(t *testing.T) {
	t.Run("removeTree failure reports 2008 and keeps folder", func(t *testing.T) {
		root := t.TempDir()
		writeNote(t, root, "work/one/a.txt", "one")
		writeNote(t, root, "work/two/b.txt", "two")
		mkdirIn(t, root, "dest")
		s := startWith(t, root)
		listed(t, s)
		oldSync := testSync
		t.Cleanup(func() { testSync = oldSync })
		calls := 0
		testSync = func(step string) {
			if step != "CopyItems:before-publish" {
				return
			}
			calls++
			if calls == 2 {
				if err := os.Mkdir(filepath.Join(root, "dest", "two"), 0o755); err != nil {
					t.Fatal(err)
				}
			}
		}
		oldRemove := removeTree
		t.Cleanup(func() { removeTree = oldRemove })
		protected := filepath.Join(root, "dest", "one")
		removeTree = func(path string) error {
			if path == protected {
				return errors.New("locked")
			}
			return oldRemove(path)
		}
		res := s.CopyItems(copyOf(s, "dest", folderItem("work/one"), folderItem("work/two")))
		if res.OK || res.Code != 2008 || res.Op != "CopyItems" || res.Detail != "dest/one" {
			t.Fatalf("CopyItems(removeTree failure) = %+v, want 2008 detail dest/one", res)
		}
		if info, err := os.Stat(protected); err != nil || !info.IsDir() {
			t.Errorf("published folder was deleted despite cleanup failure: %v, %v", info, err)
		}
		if got := readFile(t, filepath.Join(root, "dest", "one", "a.txt")); got != "one" {
			t.Errorf("published folder content changed: %q", got)
		}
		if got := readFile(t, filepath.Join(root, "work", "one", "a.txt")); got != "one" {
			t.Errorf("source changed: %q", got)
		}
		if info, err := os.Stat(filepath.Join(root, "dest", "two")); err != nil || !info.IsDir() {
			t.Errorf("external target at dest/two changed: %v, %v", info, err)
		}
		if !dirEmpty(t, root, library.StagedDir) {
			t.Error("failed cleanup left staged files")
		}
		assertDirsEmpty(t, root, library.JournalDir)
	})

	t.Run("published folder changed externally is preserved with 2008", func(t *testing.T) {
		root := t.TempDir()
		writeNote(t, root, "work/folder/a.txt", "folder")
		writeNote(t, root, "src.md", "---\nid: s1\n---\n正文\n")
		mkdirIn(t, root, "dest")
		s := startWith(t, root)
		src := findNote(t, listed(t, s), "src.md")
		oldSync := testSync
		t.Cleanup(func() { testSync = oldSync })
		fired := false
		testSync = func(step string) {
			if step != "CopyItems:before-commit" || fired {
				return
			}
			fired = true
			writeBytes(filepath.Join(root, "dest", "folder", "external.txt"), []byte("external"), 0o666)
			writeBytes(filepath.Join(root, "dest", "src.md"), []byte("外部占位"), 0o666)
		}
		res := s.CopyItems(copyOf(s, "dest", folderItem("work/folder"), noteItem(src)))
		if !fired {
			t.Fatal("sync point CopyItems:before-commit was not hit")
		}
		if res.OK || res.Code != 2008 || res.Op != "CopyItems" || res.Detail != "dest/folder" {
			t.Fatalf("CopyItems(external change) = %+v, want 2008 detail dest/folder", res)
		}
		if got := readFile(t, filepath.Join(root, "dest", "folder", "external.txt")); got != "external" {
			t.Errorf("external file was removed: %q", got)
		}
		if got := readFile(t, filepath.Join(root, "dest", "src.md")); got != "外部占位" {
			t.Errorf("external conflict file changed: %q", got)
		}
		if got := readFile(t, filepath.Join(root, "work", "folder", "a.txt")); got != "folder" {
			t.Errorf("source changed: %q", got)
		}
		if !dirEmpty(t, root, library.StagedDir) {
			t.Error("failed cleanup left staged files")
		}
		assertDirsEmpty(t, root, library.JournalDir)
	})

	t.Run("published folder replaced externally is preserved with 2008", func(t *testing.T) {
		root := t.TempDir()
		writeNote(t, root, "work/folder/a.txt", "folder")
		writeNote(t, root, "src.md", "---\nid: s1\n---\n正文\n")
		mkdirIn(t, root, "dest")
		s := startWith(t, root)
		src := findNote(t, listed(t, s), "src.md")
		oldSync := testSync
		t.Cleanup(func() { testSync = oldSync })
		fired := false
		testSync = func(step string) {
			if step != "CopyItems:before-commit" || fired {
				return
			}
			fired = true
			if err := os.RemoveAll(filepath.Join(root, "dest", "folder")); err != nil {
				t.Fatal(err)
			}
			if err := os.Mkdir(filepath.Join(root, "dest", "folder"), 0o755); err != nil {
				t.Fatal(err)
			}
			writeBytes(filepath.Join(root, "dest", "folder", "replaced.txt"), []byte("replaced"), 0o666)
			writeBytes(filepath.Join(root, "dest", "src.md"), []byte("外部占位"), 0o666)
		}
		res := s.CopyItems(copyOf(s, "dest", folderItem("work/folder"), noteItem(src)))
		if !fired {
			t.Fatal("sync point CopyItems:before-commit was not hit")
		}
		if res.OK || res.Code != 2008 || res.Op != "CopyItems" || res.Detail != "dest/folder" {
			t.Fatalf("CopyItems(replaced) = %+v, want 2008 detail dest/folder", res)
		}
		if got := readFile(t, filepath.Join(root, "dest", "folder", "replaced.txt")); got != "replaced" {
			t.Errorf("replaced folder content was removed: %q", got)
		}
		if got := readFile(t, filepath.Join(root, "dest", "src.md")); got != "外部占位" {
			t.Errorf("external conflict file changed: %q", got)
		}
		if !dirEmpty(t, root, library.StagedDir) {
			t.Error("failed cleanup left staged files")
		}
		assertDirsEmpty(t, root, library.JournalDir)
	})
}

func TestCopyItemsFailureCleansStagedAndPublishedCopies(t *testing.T) {
	t.Run("staging failure leaves nothing", func(t *testing.T) {
		root := t.TempDir()
		writeNote(t, root, "work/proj/a.txt", "hello")
		mkdirIn(t, root, "dest")
		s := startWith(t, root)
		listed(t, s)
		oldSync := testSync
		t.Cleanup(func() { testSync = oldSync })
		fired := false
		testSync = func(step string) {
			if step != "CopyItems:before-stage" || fired {
				return
			}
			fired = true
			if err := os.Rename(filepath.Join(root, "work", "proj"), filepath.Join(root, "work", "gone")); err != nil {
				t.Fatal(err)
			}
		}
		res := s.CopyItems(copyOf(s, "dest", folderItem("work/proj")))
		if !fired {
			t.Fatal("sync point CopyItems:before-stage was not hit")
		}
		if res.OK || res.Code != 2004 {
			t.Fatalf("CopyItems(staging failure) = %+v, want 2004", res)
		}
		if _, err := os.Stat(filepath.Join(root, "dest", "proj")); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("failed copy left target: %v", err)
		}
		if !dirEmpty(t, root, library.StagedDir) {
			t.Error("failed staging left files in staged dir")
		}
		assertDirsEmpty(t, root, library.JournalDir)
	})

	t.Run("publish failure rolls back earlier folders", func(t *testing.T) {
		root := t.TempDir()
		writeNote(t, root, "work/one/a.txt", "one")
		writeNote(t, root, "work/two/b.txt", "two")
		mkdirIn(t, root, "dest")
		s := startWith(t, root)
		listed(t, s)
		oldSync := testSync
		t.Cleanup(func() { testSync = oldSync })
		calls := 0
		testSync = func(step string) {
			if step != "CopyItems:before-publish" {
				return
			}
			calls++
			if calls == 2 {
				if err := os.Mkdir(filepath.Join(root, "dest", "two"), 0o755); err != nil {
					t.Fatal(err)
				}
			}
		}
		res := s.CopyItems(copyOf(s, "dest", folderItem("work/one"), folderItem("work/two")))
		if res.OK || res.Code != 1005 || res.Detail != "dest/two" {
			t.Fatalf("CopyItems(publish failure) = %+v, want 1005 detail dest/two", res)
		}
		if _, err := os.Stat(filepath.Join(root, "dest", "one")); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("published first copy was not removed: %v", err)
		}
		if info, err := os.Stat(filepath.Join(root, "dest", "two")); err != nil || !info.IsDir() {
			t.Errorf("external target at dest/two changed: %v, %v", info, err)
		}
		if !dirEmpty(t, root, library.StagedDir) {
			t.Error("failed publish left staged files")
		}
		if got := readFile(t, filepath.Join(root, "work", "one", "a.txt")); got != "one" {
			t.Errorf("source changed: %q", got)
		}
	})

	t.Run("transaction failure after publish removes folder copies", func(t *testing.T) {
		root := t.TempDir()
		writeNote(t, root, "work/folder/a.txt", "folder")
		writeNote(t, root, "src.md", "---\nid: s1\n---\n正文\n")
		mkdirIn(t, root, "dest")
		s := startWith(t, root)
		src := findNote(t, listed(t, s), "src.md")
		oldSync := testSync
		t.Cleanup(func() { testSync = oldSync })
		fired := false
		testSync = func(step string) {
			if step != "CopyItems:before-commit" || fired {
				return
			}
			fired = true
			if err := os.WriteFile(filepath.Join(root, "dest", "src.md"), []byte("外部占位"), 0o666); err != nil {
				t.Fatal(err)
			}
		}
		res := s.CopyItems(copyOf(s, "dest", folderItem("work/folder"), noteItem(src)))
		if !fired {
			t.Fatal("sync point CopyItems:before-commit was not hit")
		}
		if res.OK || res.Code != 1005 || res.Detail != "dest/src.md" {
			t.Fatalf("CopyItems(commit conflict) = %+v, want 1005 detail dest/src.md", res)
		}
		if _, err := os.Stat(filepath.Join(root, "dest", "folder")); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("published folder was not removed after commit failure: %v", err)
		}
		if got := readFile(t, filepath.Join(root, "dest", "src.md")); got != "外部占位" {
			t.Errorf("external conflict file changed: %q", got)
		}
		if !dirEmpty(t, root, library.StagedDir) {
			t.Error("failed copy left staged files")
		}
		assertDirsEmpty(t, root, library.JournalDir)
	})
}

func TestPrecheckItemsCopyDoesNotCreateFolders(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "work/proj/a.md", "---\nid: a1\n---\n![a](pics/a.png)\n")
	mkdirIn(t, root, "dest")
	s := startWith(t, root)
	listed(t, s)
	data := precheckData(t, s, precheckOf(s, "copy", "dest", folderItem("work/proj")))
	if len(data.Items) != 1 || data.Items[0].Target != "dest/proj" || data.Items[0].Notes != 1 {
		t.Fatalf("copy precheck = %+v", data)
	}
	if _, err := os.Stat(filepath.Join(root, "dest", "proj")); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("precheck created target: %v", err)
	}
	if strings.Contains(strings.Join(notePaths(t, root), ","), "dest/") {
		t.Errorf("precheck wrote files: %v", notePaths(t, root))
	}
}

func TestCopyItemsCopiesLegacyRootCovers(t *testing.T) {
	root := t.TempDir()
	innerCover := library.LegacyCoversDir + "/old-inner.png"
	topCover := library.LegacyCoversDir + "/old-top.png"
	innerData := coverPNG(t, 4, 4, true)
	topData := coverPNG(t, 6, 6, false)
	writeNote(t, root, "work/proj/inner.md", "---\ncover: "+innerCover+"\n---\n夹内\n")
	writeNote(t, root, "work/top.md", "---\ncover: "+topCover+"\n---\n顶层\n")
	if err := os.MkdirAll(filepath.Join(root, "dest"), 0o755); err != nil {
		t.Fatal(err)
	}
	for rel, data := range map[string][]byte{innerCover: innerData, topCover: topData} {
		if err := writeBytes(filepath.Join(root, filepath.FromSlash(rel)), data, 0o666); err != nil {
			t.Fatal(err)
		}
	}
	s := startWith(t, root)
	top := findNote(t, listed(t, s), "work/top.md")

	res := s.CopyItems(copyOf(s, "dest", folderItem("work/proj"), noteItem(top)))
	if !res.OK {
		t.Fatalf("CopyItems() = %+v, want ok", res)
	}
	data := res.Data.(CopyItemsData)
	byPath := map[string]int{}
	for i, n := range data.Notes {
		byPath[n.Path] = i
	}
	for _, want := range []struct {
		path string
		src  string
		ext  string
		data []byte
	}{
		{path: "dest/proj/inner.md", src: innerCover, ext: ".png", data: innerData},
		{path: "dest/top.md", src: topCover, ext: ".png", data: topData},
	} {
		i, ok := byPath[want.path]
		if !ok {
			t.Errorf("copied note %s missing: %+v", want.path, data.Notes)
			continue
		}
		copied := data.Notes[i]
		if copied.Cover == "" || copied.Cover == want.src {
			t.Errorf("%s cover = %q, want a new independent cover", want.path, copied.Cover)
			continue
		}
		if !coverRelPattern(want.ext).MatchString(copied.Cover) {
			t.Errorf("%s cover = %q, want %s/<12 base32>%s", want.path, copied.Cover, library.CoversDir, want.ext)
		}
		if got, err := os.ReadFile(filepath.Join(root, filepath.FromSlash(copied.Cover))); err != nil || !bytes.Equal(got, want.data) {
			t.Errorf("%s copied cover bytes = %q, %v; want source bytes", want.path, got, err)
		}
		if got, err := os.ReadFile(filepath.Join(root, filepath.FromSlash(want.src))); err != nil || !bytes.Equal(got, want.data) {
			t.Errorf("%s legacy source cover = %q, %v; want it left untouched", want.src, got, err)
		}
	}
}
