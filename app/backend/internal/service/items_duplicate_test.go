package service

import (
	"bytes"
	json "encoding/json/v2"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"tangzhi/internal/library"
	"tangzhi/internal/note"
)

// duplicateItemsOf 按当前代际构造一批复制目标证据。
func duplicateItemsOf(s *Service, notes ...note.Note) DuplicateItemsInput {
	in := DuplicateItemsInput{Gen: genOf(s)}
	for _, n := range notes {
		in.Items = append(in.Items, DuplicateItemTarget{ID: n.ID, Path: n.Path, BaseMTime: n.MTime})
	}
	return in
}

func TestDuplicateItemsCopiesBatchIntoSourceDirectories(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "工作/三月.md", "---\n"+
		"id: 7f3a2c\n"+
		"cover: covers/7f3a2c.png\n"+
		"created: 2026-12-01T09:00:00Z\n"+
		"updated: 2026-12-11T14:20:00Z\n"+
		"tags: [日记, 家里]\n"+
		"---\n\n三月正文\n")
	writeNote(t, root, "工作/三月 (2).md", "---\nid: occupied2\n---\n已占住序号\n")
	writeNote(t, root, "学习/四月.md", "---\nid: 8a4b5c\n---\n四月正文\n")
	writeNote(t, root, "随手记.md", "想到就写。\n")
	coverPath := filepath.Join(root, "covers", "7f3a2c.png")
	coverData := coverPNG(t, 6, 6, true)
	if err := writeBytes(coverPath, coverData, 0o666); err != nil {
		t.Fatal(err)
	}
	s := startWith(t, root)
	list := listed(t, s)
	march := findNote(t, list, "工作/三月.md")
	occupied := findNote(t, list, "工作/三月 (2).md")
	april := findNote(t, list, "学习/四月.md")
	loose := findNote(t, list, "随手记.md")
	srcMarchBefore := readFile(t, filepath.Join(root, "工作", "三月.md"))
	srcAprilBefore := readFile(t, filepath.Join(root, "学习", "四月.md"))
	srcLooseBefore := readFile(t, filepath.Join(root, "随手记.md"))
	events := captureWatch(s)
	pathsBefore, seenBefore := snapshotServiceIndex(s)

	res := s.DuplicateItems(duplicateItemsOf(s, march, april, loose))
	if !res.OK || res.Op != "" {
		t.Fatalf("DuplicateItems() = %+v, want ok with empty op", res)
	}
	data, isData := res.Data.(DuplicateItemsData)
	if !isData || len(data.Notes) != 3 {
		t.Fatalf("data = %T %+v, want 3 notes", res.Data, res.Data)
	}
	gotMarch, gotApril, gotLoose := data.Notes[0], data.Notes[1], data.Notes[2]

	if gotMarch.ID == "" || gotMarch.ID == march.ID || gotMarch.ID == occupied.ID {
		t.Errorf("march copy id = %q, want a fresh id", gotMarch.ID)
	}
	if gotMarch.Path != "工作/三月 (3).md" || gotMarch.Title != "三月 (3)" {
		t.Errorf("march copy path/title = %q/%q, want 工作/三月 (3).md/三月 (3)", gotMarch.Path, gotMarch.Title)
	}
	if gotMarch.Body != march.Body || !slices.Equal(gotMarch.Tags, []string{"日记", "家里"}) {
		t.Errorf("march copy body/tags = %q/%v", gotMarch.Body, gotMarch.Tags)
	}
	if !gotMarch.Created.Equal(savedAt) || !gotMarch.Updated.Equal(savedAt) {
		t.Errorf("march copy created/updated = %v/%v, want %v", gotMarch.Created, gotMarch.Updated, savedAt)
	}
	if gotMarch.Cover == "" || gotMarch.Cover == march.Cover || !coverRelPattern(gotMarch.ID, ".png").MatchString(gotMarch.Cover) {
		t.Errorf("march copy cover = %q, want its own %s/<new id>-<8>.png", gotMarch.Cover, library.CoversDir)
	} else if got, err := os.ReadFile(filepath.Join(root, filepath.FromSlash(gotMarch.Cover))); err != nil || !bytes.Equal(got, coverData) {
		t.Errorf("march copy cover bytes = %q, %v; want source bytes", got, err)
	}

	if gotApril.ID == "" || gotApril.ID == april.ID {
		t.Errorf("april copy id = %q, want a fresh id", gotApril.ID)
	}
	if gotApril.Path != "学习/四月 (2).md" || gotApril.Title != "四月 (2)" || gotApril.Cover != "" {
		t.Errorf("april copy path/title/cover = %q/%q/%q", gotApril.Path, gotApril.Title, gotApril.Cover)
	}
	if gotApril.Body != april.Body || gotApril.Tags == nil || len(gotApril.Tags) != 0 {
		t.Errorf("april copy body/tags = %q/%#v, want body and empty tags list", gotApril.Body, gotApril.Tags)
	}

	if gotLoose.ID == "" || gotLoose.ID == loose.ID {
		t.Errorf("loose copy id = %q, want a fresh id", gotLoose.ID)
	}
	if gotLoose.Path != "随手记 (2).md" || gotLoose.Title != "随手记 (2)" || gotLoose.Cover != "" {
		t.Errorf("loose copy path/title/cover = %q/%q/%q", gotLoose.Path, gotLoose.Title, gotLoose.Cover)
	}
	if gotLoose.Body != loose.Body || gotLoose.Tags == nil || len(gotLoose.Tags) != 0 {
		t.Errorf("loose copy body/tags = %q/%#v", gotLoose.Body, gotLoose.Tags)
	}

	newIDs := map[string]bool{march.ID: true, april.ID: true, loose.ID: true}
	newPaths := map[string]bool{march.Path: true, april.Path: true, loose.Path: true}
	for _, n := range data.Notes {
		if newIDs[n.ID] || newPaths[n.Path] {
			t.Errorf("copy %s/%s reuses a source or batch identity", n.ID, n.Path)
		}
		newIDs[n.ID], newPaths[n.Path] = true, true
	}

	for _, tc := range []struct {
		want note.Note
		src  note.Note
	}{
		{gotMarch, march},
		{gotApril, april},
		{gotLoose, loose},
	} {
		full := filepath.Join(root, filepath.FromSlash(tc.want.Path))
		info, err := os.Stat(full)
		if err != nil {
			t.Errorf("%s missing on disk: %v", tc.want.Path, err)
			continue
		}
		if tc.want.MTime != info.ModTime().UnixMilli() {
			t.Errorf("%s mtime = %d, on disk %d", tc.want.Path, tc.want.MTime, info.ModTime().UnixMilli())
		}
		disk := note.Parse(tc.want.Path, []byte(readFile(t, full)), info.ModTime())
		if disk.ID != tc.want.ID || disk.Body != tc.src.Body || !slices.Equal(disk.Tags, tc.src.Tags) || disk.Cover != tc.want.Cover {
			t.Errorf("%s on disk = %+v, want copy of %+v", tc.want.Path, disk, tc.src)
		}
	}

	if got := readFile(t, filepath.Join(root, "工作", "三月.md")); got != srcMarchBefore {
		t.Errorf("source march changed: %q", got)
	}
	if got := readFile(t, filepath.Join(root, "学习", "四月.md")); got != srcAprilBefore {
		t.Errorf("source april changed: %q", got)
	}
	if got := readFile(t, filepath.Join(root, "随手记.md")); got != srcLooseBefore {
		t.Errorf("source loose changed: %q", got)
	}
	if got, err := os.ReadFile(coverPath); err != nil || !bytes.Equal(got, coverData) {
		t.Errorf("source cover changed: %q, %v", got, err)
	}

	paths, seen := snapshotServiceIndex(s)
	if len(paths) != len(pathsBefore)+3 || len(seen) != len(seenBefore)+3 {
		t.Errorf("index sizes after duplicate: paths=%d seen=%d, want +3", len(paths), len(seen))
	}
	if !slices.Equal(paths[march.ID], []string{"工作/三月.md"}) || !slices.Equal(paths[gotMarch.ID], []string{gotMarch.Path}) {
		t.Errorf("index for march copies = %v / %v", paths[march.ID], paths[gotMarch.ID])
	}
	if !slices.Equal(paths[occupied.ID], []string{"工作/三月 (2).md"}) {
		t.Errorf("occupied note index changed: %v", paths[occupied.ID])
	}
	s.pollWatch()
	if len(*events) != 0 {
		t.Errorf("own batch copy produced external events: %+v", *events)
	}
}

func TestDuplicateItemsHandlesCoverOwnershipAndSharedCover(t *testing.T) {
	t.Run("shared app cover gets one independent copy per note", func(t *testing.T) {
		s, root, _, coverFull, coverData, a, b := setupSharedCoverNotes(t)
		srcA := readFile(t, filepath.Join(root, "notes", "a.md"))
		srcB := readFile(t, filepath.Join(root, "notes", "b.md"))

		res := s.DuplicateItems(duplicateItemsOf(s, a, b))
		if !res.OK {
			t.Fatalf("DuplicateItems() = %+v", res)
		}
		notes := res.Data.(DuplicateItemsData).Notes
		if len(notes) != 2 {
			t.Fatalf("notes = %v, want 2", notes)
		}
		seenCovers := map[string]bool{}
		for _, n := range notes {
			if n.ID == a.ID || n.Cover == "" || n.Cover == a.Cover {
				t.Errorf("copy %s cover = %q, want its own cover", n.ID, n.Cover)
				continue
			}
			if !coverRelPattern(n.ID, ".png").MatchString(n.Cover) {
				t.Errorf("copy cover = %q, want %s/<new id>-<8>.png", n.Cover, library.CoversDir)
			}
			seenCovers[n.Cover] = true
			if got, err := os.ReadFile(filepath.Join(root, filepath.FromSlash(n.Cover))); err != nil || !bytes.Equal(got, coverData) {
				t.Errorf("copy cover bytes = %q, %v; want source bytes", got, err)
			}
		}
		if len(seenCovers) != 2 {
			t.Errorf("cover paths = %v, want two distinct files", seenCovers)
		}
		if got, err := os.ReadFile(coverFull); err != nil || !bytes.Equal(got, coverData) {
			t.Errorf("source shared cover changed: %q, %v", got, err)
		}
		if readFile(t, filepath.Join(root, "notes", "a.md")) != srcA || readFile(t, filepath.Join(root, "notes", "b.md")) != srcB {
			t.Error("source notes changed")
		}
	})

	t.Run("external cover is referenced not copied", func(t *testing.T) {
		root := t.TempDir()
		external := coverPNG(t, 4, 4, true)
		if err := writeBytes(filepath.Join(root, "pics", "a.png"), external, 0o666); err != nil {
			t.Fatal(err)
		}
		writeNote(t, root, "notes/源.md", "---\nid: src1\ncover: pics/a.png\n---\n正文\n")
		s := startWith(t, root)
		src := findNote(t, listed(t, s), "notes/源.md")
		srcBefore := readFile(t, filepath.Join(root, "notes", "源.md"))

		res := s.DuplicateItems(duplicateItemsOf(s, src))
		if !res.OK {
			t.Fatalf("DuplicateItems() = %+v", res)
		}
		dup := res.Data.(DuplicateItemsData).Notes[0]
		if dup.Cover != "" {
			t.Errorf("copy cover = %q, want none for an external cover", dup.Cover)
		}
		if readFile(t, filepath.Join(root, "notes", "源.md")) != srcBefore {
			t.Error("source note changed")
		}
		if got, err := os.ReadFile(filepath.Join(root, "pics", "a.png")); err != nil || !bytes.Equal(got, external) {
			t.Errorf("external cover changed: %q, %v", got, err)
		}
	})

	t.Run("missing app cover still copies without cover", func(t *testing.T) {
		root := t.TempDir()
		writeNote(t, root, "notes/源.md", "---\nid: 7f3a2c\ncover: covers/7f3a2c.png\n---\n正文\n")
		s := startWith(t, root)
		src := findNote(t, listed(t, s), "notes/源.md")

		res := s.DuplicateItems(duplicateItemsOf(s, src))
		if !res.OK {
			t.Fatalf("DuplicateItems() = %+v, want success without the missing cover", res)
		}
		dup := res.Data.(DuplicateItemsData).Notes[0]
		if dup.Cover != "" || dup.Path != "notes/源 (2).md" || dup.Body != src.Body {
			t.Errorf("copy = %+v, want a copy without cover", dup)
		}
	})

	t.Run("covers dir being a file reports write failed without residue", func(t *testing.T) {
		root := t.TempDir()
		writeNote(t, root, "notes/源.md", "---\nid: a1\ncover: covers/a1.png\n---\n正文\n")
		coverData := coverPNG(t, 4, 4, true)
		if err := writeBytes(filepath.Join(root, "covers", "a1.png"), coverData, 0o666); err != nil {
			t.Fatal(err)
		}
		s := startWith(t, root)
		src := findNote(t, listed(t, s), "notes/源.md")
		srcBefore := readFile(t, filepath.Join(root, "notes", "源.md"))
		pathsBefore, seenBefore := snapshotServiceIndex(s)
		content := occupyDirWithFile(t, root, library.CoversDir)

		res := s.DuplicateItems(duplicateItemsOf(s, src))
		if res.OK || res.Code != 2002 || res.Op != "DuplicateItems" {
			t.Fatalf("DuplicateItems() = %+v, want 2002", res)
		}
		assertServiceIndexUnchanged(t, s, pathsBefore, seenBefore)
		if got := readFile(t, filepath.Join(root, "notes", "源.md")); got != srcBefore {
			t.Errorf("source note changed: %q", got)
		}
		if got, err := os.ReadFile(filepath.Join(root, "covers", "a1.png")); err != nil || !bytes.Equal(got, coverData) {
			t.Errorf("source cover changed: %q, %v", got, err)
		}
		if got := readFile(t, filepath.Join(root, filepath.FromSlash(library.CoversDir))); got != content {
			t.Errorf("file occupying covers dir changed: %q", got)
		}
		if got := notePaths(t, root); !slices.Equal(got, []string{"notes/源.md"}) {
			t.Errorf("notes after failed copy = %v, want only source", got)
		}
		assertDirsEmpty(t, root, library.StagedDir, library.JournalDir)
	})
}

func TestDuplicateItemsRetriesExternalNameAndRechecksSources(t *testing.T) {
	t.Run("external collision rolls back and retries with next name", func(t *testing.T) {
		root := t.TempDir()
		writeNote(t, root, "notes/甲.md", "---\nid: a1\ncover: covers/a1.png\n---\n甲正文\n")
		writeNote(t, root, "notes/乙.md", "---\nid: b2\n---\n乙正文\n")
		coverData := coverPNG(t, 4, 4, true)
		if err := writeBytes(filepath.Join(root, "covers", "a1.png"), coverData, 0o666); err != nil {
			t.Fatal(err)
		}
		s := startWith(t, root)
		list := listed(t, s)
		a := findNote(t, list, "notes/甲.md")
		b := findNote(t, list, "notes/乙.md")
		aBefore := readFile(t, filepath.Join(root, "notes", "甲.md"))
		bBefore := readFile(t, filepath.Join(root, "notes", "乙.md"))
		pathsBefore, _ := snapshotServiceIndex(s)
		events := captureWatch(s)

		oldSync := testSync
		t.Cleanup(func() { testSync = oldSync })
		once := false
		testSync = func(step string) {
			if step == "DuplicateItems:before-commit" && !once {
				once = true
				writeNote(t, root, "notes/乙 (2).md", "外部占位\n")
			}
		}

		res := s.DuplicateItems(duplicateItemsOf(s, a, b))
		if !res.OK {
			t.Fatalf("DuplicateItems() = %+v", res)
		}
		notes := res.Data.(DuplicateItemsData).Notes
		if len(notes) != 2 {
			t.Fatalf("notes = %v, want 2", notes)
		}
		if notes[0].Path != "notes/甲 (2).md" || notes[1].Path != "notes/乙 (3).md" {
			t.Errorf("paths = %q/%q, want notes/甲 (2).md and notes/乙 (3).md", notes[0].Path, notes[1].Path)
		}
		if got := readFile(t, filepath.Join(root, "notes", "乙 (2).md")); got != "外部占位\n" {
			t.Errorf("external collision file changed: %q", got)
		}
		if readFile(t, filepath.Join(root, "notes", "甲.md")) != aBefore || readFile(t, filepath.Join(root, "notes", "乙.md")) != bBefore {
			t.Error("source notes changed")
		}
		if got, err := os.ReadFile(filepath.Join(root, "covers", "a1.png")); err != nil || !bytes.Equal(got, coverData) {
			t.Errorf("source cover changed: %q, %v", got, err)
		}
		if !coverRelPattern(notes[0].ID, ".png").MatchString(notes[0].Cover) {
			t.Errorf("copy cover = %q, want new path", notes[0].Cover)
		}
		ents, err := os.ReadDir(filepath.Join(root, filepath.FromSlash(library.CoversDir)))
		if err != nil {
			t.Fatal(err)
		}
		if len(ents) != 1 || notes[0].Cover != library.CoversDir+"/"+ents[0].Name() {
			t.Errorf("covers dir = %v, want only the final copy cover %q", ents, notes[0].Cover)
		}
		assertDirsEmpty(t, root, library.StagedDir, library.JournalDir)
		paths, seen := snapshotServiceIndex(s)
		if len(paths) != len(pathsBefore)+2 || len(seen) != len(pathsBefore)+2 {
			t.Errorf("index sizes after retry: paths=%d seen=%d, want +2", len(paths), len(seen))
		}
		if !slices.Contains(paths[a.ID], "notes/甲.md") || !slices.Contains(paths[notes[0].ID], notes[0].Path) ||
			!slices.Contains(paths[notes[1].ID], notes[1].Path) {
			t.Errorf("index after retry = %v", paths)
		}
		s.pollWatch()
		for _, ev := range *events {
			if ev.Note != nil && (ev.Note.ID == notes[0].ID || ev.Note.ID == notes[1].ID) {
				t.Errorf("own copy produced external event: %+v", ev)
			}
			if ev.Path == notes[0].Path || ev.Path == notes[1].Path {
				t.Errorf("own copy path produced external event: %+v", ev)
			}
		}
	})

	t.Run("source change before retry rejects the whole batch", func(t *testing.T) {
		root := t.TempDir()
		writeNote(t, root, "notes/甲.md", "---\nid: a1\n---\n甲正文\n")
		writeNote(t, root, "notes/乙.md", "---\nid: b2\ncover: covers/b2.png\n---\n乙正文\n")
		coverData := coverPNG(t, 4, 4, true)
		if err := writeBytes(filepath.Join(root, "covers", "b2.png"), coverData, 0o666); err != nil {
			t.Fatal(err)
		}
		s := startWith(t, root)
		list := listed(t, s)
		a := findNote(t, list, "notes/甲.md")
		b := findNote(t, list, "notes/乙.md")
		pathsBefore, seenBefore := snapshotServiceIndex(s)

		oldSync := testSync
		t.Cleanup(func() { testSync = oldSync })
		once := false
		testSync = func(step string) {
			if step == "DuplicateItems:before-commit" && !once {
				once = true
				writeNote(t, root, "notes/甲 (2).md", "外部占位\n")
				writeNote(t, root, "notes/乙.md", "---\nid: b2\ncover: covers/b2.png\n---\n被外部改了\n")
			}
		}

		res := s.DuplicateItems(duplicateItemsOf(s, b, a))
		if res.OK || res.Code != 2004 || res.Op != "DuplicateItems" || res.Data != nil {
			t.Fatalf("DuplicateItems() = %+v, want 2004", res)
		}
		if got := readFile(t, filepath.Join(root, "notes", "甲 (2).md")); got != "外部占位\n" {
			t.Errorf("external collision file changed: %q", got)
		}
		if got := readFile(t, filepath.Join(root, "notes", "乙.md")); !strings.Contains(got, "被外部改了") {
			t.Errorf("external source change lost: %q", got)
		}
		if _, err := os.Stat(filepath.Join(root, "notes", "乙 (2).md")); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("rolled-back copy still exists: %v", err)
		}
		if got, err := os.ReadFile(filepath.Join(root, "covers", "b2.png")); err != nil || !bytes.Equal(got, coverData) {
			t.Errorf("source cover changed: %q, %v", got, err)
		}
		if !dirEmpty(t, root, library.CoversDir) {
			t.Errorf("rolled-back cover copy remained in %s", library.CoversDir)
		}
		assertDirsEmpty(t, root, library.StagedDir, library.JournalDir)
		assertServiceIndexUnchanged(t, s, pathsBefore, seenBefore)
	})

	t.Run("repeated collisions exhaust retries with 2007 and no residue", func(t *testing.T) {
		root := t.TempDir()
		writeNote(t, root, "notes/甲.md", "---\nid: a1\ncover: covers/a1.png\n---\n甲正文\n")
		coverData := coverPNG(t, 4, 4, true)
		if err := writeBytes(filepath.Join(root, "covers", "a1.png"), coverData, 0o666); err != nil {
			t.Fatal(err)
		}
		s := startWith(t, root)
		src := findNote(t, listed(t, s), "notes/甲.md")
		pathsBefore, seenBefore := snapshotServiceIndex(s)

		oldSync := testSync
		t.Cleanup(func() { testSync = oldSync })
		attempts := 0
		testSync = func(step string) {
			if step != "DuplicateItems:before-commit" {
				return
			}
			attempts++
			taken, err := library.TakenIn(root, "notes")
			if err != nil {
				t.Fatal(err)
			}
			writeNote(t, root, note.FileRel("notes/甲.md", "甲", taken), "外部占位\n")
		}

		res := s.DuplicateItems(duplicateItemsOf(s, src))
		if res.OK || res.Code != 2007 || res.Op != "DuplicateItems" || res.Data != nil || res.Detail != "" {
			t.Fatalf("DuplicateItems() = %+v, want 2007 with no data or detail", res)
		}
		if attempts != 5 {
			t.Errorf("attempts = %d, want 5", attempts)
		}
		for _, rel := range []string{"notes/甲.md", "notes/甲 (2).md", "notes/甲 (3).md", "notes/甲 (4).md", "notes/甲 (5).md", "notes/甲 (6).md"} {
			if _, err := os.Stat(filepath.Join(root, filepath.FromSlash(rel))); err != nil {
				t.Errorf("%s missing: %v", rel, err)
			}
		}
		if got := readFile(t, filepath.Join(root, "notes", "甲.md")); !strings.Contains(got, "甲正文") {
			t.Errorf("source changed: %q", got)
		}
		if got, err := os.ReadFile(filepath.Join(root, "covers", "a1.png")); err != nil || !bytes.Equal(got, coverData) {
			t.Errorf("source cover changed: %q, %v", got, err)
		}
		if !dirEmpty(t, root, library.CoversDir) {
			t.Errorf("failed attempts left cover files in %s", library.CoversDir)
		}
		assertDirsEmpty(t, root, library.StagedDir, library.JournalDir)
		assertServiceIndexUnchanged(t, s, pathsBefore, seenBefore)
	})
}

func TestDuplicateItemsRollsBackMidCommit(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "notes/甲.md", "---\nid: a1\ncover: covers/a1.png\n---\n甲正文\n")
	writeNote(t, root, "other/乙.md", "---\nid: b2\n---\n乙正文\n")
	writeNote(t, root, "vanish/丙.md", "---\nid: c3\n---\n丙正文\n")
	coverData := coverPNG(t, 4, 4, true)
	if err := writeBytes(filepath.Join(root, "covers", "a1.png"), coverData, 0o666); err != nil {
		t.Fatal(err)
	}
	s := startWith(t, root)
	list := listed(t, s)
	a := findNote(t, list, "notes/甲.md")
	b := findNote(t, list, "other/乙.md")
	c := findNote(t, list, "vanish/丙.md")
	aBefore := readFile(t, filepath.Join(root, "notes", "甲.md"))
	bBefore := readFile(t, filepath.Join(root, "other", "乙.md"))
	cBefore := readFile(t, filepath.Join(root, "vanish", "丙.md"))
	pathsBefore, seenBefore := snapshotServiceIndex(s)

	oldSync := testSync
	t.Cleanup(func() { testSync = oldSync })
	fired := false
	testSync = func(step string) {
		if step != "DuplicateItems:before-commit" || fired {
			return
		}
		fired = true
		// 让第三篇副本的目标目录在提交生效前消失：前两篇已落位后事务必须整体回滚。
		if err := os.Rename(filepath.Join(root, "vanish"), filepath.Join(root, "vanish-moved")); err != nil {
			t.Fatal(err)
		}
	}

	res := s.DuplicateItems(duplicateItemsOf(s, a, b, c))
	if !fired {
		t.Fatal("sync point DuplicateItems:before-commit was not hit")
	}
	if res.OK || res.Code != 2007 || res.Op != "DuplicateItems" || res.Data != nil || res.Detail != "" {
		t.Fatalf("DuplicateItems() = %+v, want 2007 with no data or detail", res)
	}
	for _, rel := range []string{"notes/甲 (2).md", "other/乙 (2).md"} {
		if _, err := os.Stat(filepath.Join(root, filepath.FromSlash(rel))); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("rolled-back copy %s still exists: %v", rel, err)
		}
	}
	if readFile(t, filepath.Join(root, "notes", "甲.md")) != aBefore ||
		readFile(t, filepath.Join(root, "other", "乙.md")) != bBefore ||
		readFile(t, filepath.Join(root, "vanish-moved", "丙.md")) != cBefore {
		t.Error("source notes changed after rollback")
	}
	if got, err := os.ReadFile(filepath.Join(root, "covers", "a1.png")); err != nil || !bytes.Equal(got, coverData) {
		t.Errorf("source cover changed: %q, %v", got, err)
	}
	if !dirEmpty(t, root, library.CoversDir) {
		t.Errorf("rolled-back copy cover remained in %s", library.CoversDir)
	}
	assertDirsEmpty(t, root, library.StagedDir, library.JournalDir)
	if got := notePaths(t, root); !slices.Equal(got, []string{"notes/甲.md", "other/乙.md", "vanish-moved/丙.md"}) {
		t.Errorf("notes after rollback = %v", got)
	}
	assertServiceIndexUnchanged(t, s, pathsBefore, seenBefore)
}

func TestDuplicateItemsRejectsBadTargetsWithoutWriting(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "notes/甲.md", "---\nid: a1\n---\n甲正文\n")
	writeNote(t, root, "notes/乙.md", "---\nid: b2\n---\n乙正文\n")
	s := startWith(t, root)
	list := listed(t, s)
	a := findNote(t, list, "notes/甲.md")
	b := findNote(t, list, "notes/乙.md")
	pathsBefore, seenBefore := snapshotServiceIndex(s)
	gen := genOf(s)

	bad := map[string]DuplicateItemsInput{
		"empty list":                   {Gen: gen},
		"unknown id":                   {Gen: gen, Items: []DuplicateItemTarget{{ID: "没有这篇", Path: "notes/甲.md", BaseMTime: a.MTime}}},
		"path not indexed":             {Gen: gen, Items: []DuplicateItemTarget{{ID: a.ID, Path: "notes/不存在.md", BaseMTime: a.MTime}}},
		"path owned by another id":     {Gen: gen, Items: []DuplicateItemTarget{{ID: b.ID, Path: "notes/甲.md", BaseMTime: a.MTime}}},
		"missing base mtime":           {Gen: gen, Items: []DuplicateItemTarget{{ID: a.ID, Path: "notes/甲.md", BaseMTime: 0}}},
		"conflicting duplicate target": {Gen: gen, Items: []DuplicateItemTarget{{ID: a.ID, Path: a.Path, BaseMTime: a.MTime}, {ID: a.ID, Path: a.Path, BaseMTime: a.MTime - 1}}},
		"stale gen":                    {Gen: gen + 1, Items: []DuplicateItemTarget{{ID: a.ID, Path: a.Path, BaseMTime: a.MTime}}},
		"missing gen":                  {Gen: 0, Items: []DuplicateItemTarget{{ID: a.ID, Path: a.Path, BaseMTime: a.MTime}}},
	}
	for name, in := range bad {
		res := s.DuplicateItems(in)
		if res.OK || res.Code != 1001 || res.Op != "DuplicateItems" {
			t.Errorf("%s: DuplicateItems() = %+v, want 1001", name, res)
		}
	}
	if got := notePaths(t, root); !slices.Equal(got, []string{"notes/乙.md", "notes/甲.md"}) {
		t.Errorf("notes after rejected requests = %v, want sources only", got)
	}
	assertServiceIndexUnchanged(t, s, pathsBefore, seenBefore)

	t.Run("no root", func(t *testing.T) {
		noRoot := New(t.TempDir())
		res := noRoot.DuplicateItems(DuplicateItemsInput{Gen: 1, Items: []DuplicateItemTarget{{ID: "x", Path: "x.md", BaseMTime: 1}}})
		if res.OK || res.Code != 1001 || res.Op != "DuplicateItems" {
			t.Fatalf("DuplicateItems() without root = %+v, want 1001", res)
		}
	})

	t.Run("identical duplicate target merges into one copy", func(t *testing.T) {
		root := t.TempDir()
		writeNote(t, root, "notes/甲.md", "---\nid: a1\n---\n甲正文\n")
		s := startWith(t, root)
		a := findNote(t, listed(t, s), "notes/甲.md")
		in := duplicateItemsOf(s, a)
		in.Items = append(in.Items, in.Items[0])

		res := s.DuplicateItems(in)
		if !res.OK {
			t.Fatalf("DuplicateItems(duplicate target) = %+v, want ok", res)
		}
		notes := res.Data.(DuplicateItemsData).Notes
		if len(notes) != 1 || notes[0].Path != "notes/甲 (2).md" || notes[0].ID == a.ID {
			t.Errorf("notes = %+v, want one fresh copy", notes)
		}
		if got := notePaths(t, root); !slices.Equal(got, []string{"notes/甲 (2).md", "notes/甲.md"}) {
			t.Errorf("notes on disk = %v, want source and one copy", got)
		}
	})

	t.Run("one changed source rejects the whole batch", func(t *testing.T) {
		root := t.TempDir()
		writeNote(t, root, "notes/甲.md", "---\nid: a1\n---\n甲正文\n")
		writeNote(t, root, "notes/乙.md", "---\nid: b2\n---\n乙正文\n")
		s := startWith(t, root)
		list := listed(t, s)
		a := findNote(t, list, "notes/甲.md")
		b := findNote(t, list, "notes/乙.md")
		pathsBefore, seenBefore := snapshotServiceIndex(s)
		writeNote(t, root, "notes/乙.md", "---\nid: b2\n---\n乙被外部改了\n")

		res := s.DuplicateItems(duplicateItemsOf(s, a, b))
		if res.OK || res.Code != 2004 || res.Op != "DuplicateItems" || res.Data != nil {
			t.Fatalf("DuplicateItems() = %+v, want 2004", res)
		}
		if got := notePaths(t, root); !slices.Equal(got, []string{"notes/乙.md", "notes/甲.md"}) {
			t.Errorf("notes after version mismatch = %v, want sources only", got)
		}
		if got := readFile(t, filepath.Join(root, "notes", "乙.md")); !strings.Contains(got, "乙被外部改了") {
			t.Errorf("external source change lost: %q", got)
		}
		assertServiceIndexUnchanged(t, s, pathsBefore, seenBefore)
	})

	t.Run("unreadable source", func(t *testing.T) {
		root := t.TempDir()
		writeNote(t, root, "notes/甲.md", "---\nid: a1\n---\n甲正文\n")
		writeNote(t, root, "notes/乙.md", "---\nid: b2\n---\n乙正文\n")
		s := startWith(t, root)
		list := listed(t, s)
		a := findNote(t, list, "notes/甲.md")
		b := findNote(t, list, "notes/乙.md")
		unlock := lockFileExclusive(t, filepath.Join(root, "notes", "乙.md"))

		res := s.DuplicateItems(duplicateItemsOf(s, a, b))
		unlock()
		if res.OK || res.Code != 2003 || res.Op != "DuplicateItems" || res.Data != nil {
			t.Fatalf("DuplicateItems() = %+v, want 2003", res)
		}
		if got := notePaths(t, root); !slices.Equal(got, []string{"notes/乙.md", "notes/甲.md"}) {
			t.Errorf("notes after unreadable source = %v, want sources only", got)
		}
	})

	t.Run("waiting request goes stale after root switch", func(t *testing.T) {
		rootA, rootB := t.TempDir(), t.TempDir()
		writeNote(t, rootA, "notes/甲.md", "---\nid: a1\n---\nA 正文\n")
		writeNote(t, rootB, "notes/甲.md", "---\nid: a1\n---\nB 正文\n")
		s := startWith(t, rootA)
		a := findNote(t, listed(t, s), "notes/甲.md")
		in := duplicateItemsOf(s, a)

		res := whileCaptured(t, s, "DuplicateItems:captured", func() Result {
			return s.DuplicateItems(in)
		}, func() {
			s.setRoot(rootB)
		})
		if res.OK || res.Code != 1001 || res.Op != "DuplicateItems" {
			t.Fatalf("DuplicateItems(waiting) = %+v, want 1001", res)
		}
		if got := notePaths(t, rootA); !slices.Equal(got, []string{"notes/甲.md"}) {
			t.Errorf("notes under old root = %v, want only the source", got)
		}
		if got := notePaths(t, rootB); !slices.Equal(got, []string{"notes/甲.md"}) {
			t.Errorf("notes under new root = %v, want only the source", got)
		}
	})
}

func TestDuplicateItemsWireShape(t *testing.T) {
	in := DuplicateItemsInput{Gen: 3, Items: []DuplicateItemTarget{{ID: "i", Path: "p.md", BaseMTime: 7}}}
	b, err := json.Marshal(in, wire)
	if err != nil {
		t.Fatal(err)
	}
	want := `{"gen":3,"items":[{"id":"i","path":"p.md","baseMtime":7}]}`
	if string(b) != want {
		t.Errorf("input wire = %s, want %s", b, want)
	}
	res := ok(DuplicateItemsData{Notes: []note.Note{{
		Meta:  note.Meta{ID: "new", Tags: []string{}, Created: savedAt, Updated: savedAt},
		Title: "p (2)",
		Path:  "p (2).md",
		Body:  "正文",
		MTime: 9,
	}}})
	b, err = json.Marshal(res, wire)
	if err != nil {
		t.Fatal(err)
	}
	want = `{"ok":true,"data":{"notes":[{"id":"new","tags":[],"created":"2026-12-12T12:00:00Z","updated":"2026-12-12T12:00:00Z","title":"p (2)","path":"p (2).md","body":"正文","mtime":9}]}}`
	if string(b) != want {
		t.Errorf("result wire = %s, want %s", b, want)
	}
}
