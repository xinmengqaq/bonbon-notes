package service

import (
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"tangzhi/internal/library"
	"tangzhi/internal/note"
)

func noteItem(n note.Note) ItemTarget {
	return ItemTarget{ID: n.ID, Path: n.Path, BaseMTime: n.MTime}
}

func folderItem(path string) ItemTarget {
	return ItemTarget{Kind: "folder", Path: path}
}

func folderPrint(s *Service, path string) string {
	res := s.InspectFolder(InspectFolderInput{Path: path, Gen: genOf(s)})
	if !res.OK {
		return ""
	}
	data, ok := res.Data.(InspectFolderData)
	if !ok {
		return ""
	}
	return data.Fingerprint
}

func moveOf(s *Service, dest string, items ...ItemTarget) MoveItemsInput {
	for i := range items {
		if items[i].Kind == "folder" && items[i].Fingerprint == "" {
			items[i].Fingerprint = folderPrint(s, items[i].Path)
		}
	}
	return MoveItemsInput{Gen: genOf(s), Dest: dest, Items: items}
}

func copyOf(s *Service, dest string, items ...ItemTarget) CopyItemsInput {
	return CopyItemsInput{Gen: genOf(s), Dest: dest, Items: items}
}

func precheckOf(s *Service, op, dest string, items ...ItemTarget) PrecheckItemsInput {
	return PrecheckItemsInput{Gen: genOf(s), Op: op, Dest: dest, Items: items}
}

func precheckData(t *testing.T, s *Service, in PrecheckItemsInput) PrecheckItemsData {
	t.Helper()
	res := s.PrecheckItems(in)
	if !res.OK || res.Op != "" {
		t.Fatalf("PrecheckItems() = %+v, want ok with empty op", res)
	}
	data, ok := res.Data.(PrecheckItemsData)
	if !ok {
		t.Fatalf("PrecheckItems() data = %T, want PrecheckItemsData", res.Data)
	}
	return data
}

func TestPrecheckItemsMoveAndCopyReadOnly(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "work/plan.md", "---\nid: p1\n---\n计划\n")
	writeNote(t, root, "archive/plan.md", "---\nid: p2\n---\n占位\n")
	writeNote(t, root, "work/proj/req.md", "---\nid: r1\n---\n![a](pics/a.png)\n")
	writeNote(t, root, "work/proj/pics/a.png", "not md")
	mkdirIn(t, root, "work/proj/sub", "archive")
	writeBytes(filepath.Join(root, "work", "proj", "sub", "data.txt"), []byte("x"), 0o666)
	writeNote(t, root, "rootnote.md", "![x](../outside.png)\n")
	writeNote(t, root, "outside.md", "![p](work/proj/pics/a.png)\n")
	s := startWith(t, root)
	list := listed(t, s)
	plan := findNote(t, list, "work/plan.md")
	pathsBefore, seenBefore := snapshotServiceIndex(s)
	filesBefore := notePaths(t, root)
	dirsBefore := readDirs(t, root)

	data := precheckData(t, s, precheckOf(s, "move", "archive", folderItem("work/proj"), noteItem(plan), ItemTarget{ID: findNote(t, list, "rootnote.md").ID, Path: "rootnote.md", BaseMTime: findNote(t, list, "rootnote.md").MTime}))
	if len(data.Items) != 3 {
		t.Fatalf("precheck items = %+v, want 3", data.Items)
	}
	byPath := map[string]PrecheckItem{}
	for _, item := range data.Items {
		byPath[item.Path] = item
	}
	planItem := byPath["work/plan.md"]
	if planItem.Kind != "note" || !planItem.Conflict || planItem.Target != "archive/plan.md" || planItem.Notes != 1 {
		t.Errorf("plan precheck = %+v, want conflicting note targeting archive/plan.md", planItem)
	}
	folder := byPath["work/proj"]
	wantFingerprint := folderPrint(s, "work/proj")
	if folder.Kind != "folder" || folder.Conflict || folder.Target != "archive/proj" || folder.Notes != 1 || folder.OtherFiles != 2 || folder.Subfolders != 2 || folder.Fingerprint == "" || folder.Fingerprint != wantFingerprint {
		t.Errorf("folder precheck = %+v, want counts 1/2/2, target archive/proj, fingerprint %s", folder, wantFingerprint)
	}
	rootNote := byPath["rootnote.md"]
	if rootNote.Fingerprint != "" {
		t.Errorf("note precheck fingerprint = %q, want empty", rootNote.Fingerprint)
	}
	if !slices.Contains(rootNote.Unresolved, "rootnote.md") {
		t.Errorf("rootnote precheck = %+v, want unresolved rootnote.md", rootNote)
	}
	if !slices.Equal(data.Conflicts, []string{"archive/plan.md"}) {
		t.Errorf("precheck conflicts = %v, want [archive/plan.md]", data.Conflicts)
	}
	if !slices.Equal(data.ReferencedBy, []string{"outside.md"}) {
		t.Errorf("precheck referencedBy = %v, want [outside.md]", data.ReferencedBy)
	}

	// 同目录与同父目录都报告无需移动。
	noop := precheckData(t, s, precheckOf(s, "move", "work", noteItem(plan), folderItem("work/proj")))
	if len(noop.Items) != 2 || !noop.Items[0].NoOp || noop.Items[0].Target != "work/proj" ||
		!noop.Items[1].NoOp || noop.Items[1].Target != "work/plan.md" {
		t.Errorf("noop precheck = %+v", noop.Items)
	}

	// 复制预检显示自动编号后的目标名；不报告外部引用（源目录不动）。
	cp := precheckData(t, s, precheckOf(s, "copy", "archive", folderItem("work/proj"), noteItem(plan)))
	if len(cp.Items) != 2 || cp.Conflicts != nil || cp.ReferencedBy != nil {
		t.Fatalf("copy precheck = %+v", cp)
	}
	if cp.Items[0].Target != "archive/proj" || cp.Items[1].Target != "archive/plan (2).md" {
		t.Errorf("copy targets = %q/%q, want archive/proj and archive/plan (2).md", cp.Items[0].Target, cp.Items[1].Target)
	}
	if cp.Items[0].Fingerprint == "" || cp.Items[0].Fingerprint != wantFingerprint {
		t.Errorf("copy precheck folder fingerprint = %q, want %s", cp.Items[0].Fingerprint, wantFingerprint)
	}
	sameParent := precheckData(t, s, precheckOf(s, "copy", "work", folderItem("work/proj")))
	if len(sameParent.Items) != 1 || sameParent.Items[0].Target != "work/proj (2)" {
		t.Errorf("copy into same parent precheck = %+v, want work/proj (2)", sameParent.Items)
	}

	if got := notePaths(t, root); !slices.Equal(got, filesBefore) {
		t.Errorf("precheck changed note files: %v -> %v", filesBefore, got)
	}
	if got := readDirs(t, root); !slices.Equal(got, dirsBefore) {
		t.Errorf("precheck changed dirs: %v -> %v", dirsBefore, got)
	}
	assertServiceIndexUnchanged(t, s, pathsBefore, seenBefore)

	// 非法输入与代际按既有语义拒绝。
	for name, in := range map[string]PrecheckItemsInput{
		"bad op":         {Gen: genOf(s), Op: "delete", Dest: "archive", Items: []ItemTarget{noteItem(plan)}},
		"missing dest":   {Gen: genOf(s), Op: "move", Dest: "nope", Items: []ItemTarget{noteItem(plan)}},
		"app dest":       {Gen: genOf(s), Op: "move", Dest: ".bonbon-notes", Items: []ItemTarget{noteItem(plan)}},
		"stale gen":      {Gen: genOf(s) + 1, Op: "move", Dest: "archive", Items: []ItemTarget{noteItem(plan)}},
		"wrong id":       {Gen: genOf(s), Op: "move", Dest: "archive", Items: []ItemTarget{{ID: "nope", Path: "work/plan.md", BaseMTime: plan.MTime}}},
		"folder with id": {Gen: genOf(s), Op: "move", Dest: "archive", Items: []ItemTarget{{Kind: "folder", ID: "x", Path: "work/proj"}}},
		"folder base":    {Gen: genOf(s), Op: "move", Dest: "archive", Items: []ItemTarget{{Kind: "folder", Path: "work/proj", BaseMTime: 1}}},
		"inconsistent":   {Gen: genOf(s), Op: "move", Dest: "archive", Items: []ItemTarget{noteItem(plan), {ID: plan.ID, Path: plan.Path, BaseMTime: plan.MTime + 1}}},
		"missing field":  {Gen: genOf(s), Op: "move", Dest: "archive", Items: []ItemTarget{{ID: plan.ID, Path: "work/plan.md"}}},
		"empty folder":   {Gen: genOf(s), Op: "move", Dest: "archive", Items: []ItemTarget{{Kind: "folder"}}},
	} {
		res := s.PrecheckItems(in)
		if res.OK || res.Code != 1001 {
			t.Errorf("%s: PrecheckItems() = %+v, want 1001", name, res)
		}
	}
}

func TestMoveItemsMovesNotesPinsDerivedIDAndUpdatesIndex(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "work/req.md", "---\n"+
		"id: n1\n"+
		"created: 2026-12-01T09:00:00+08:00\n"+
		"updated: 2026-12-11T14:20:00+08:00\n"+
		"tags: [a, b]\n"+
		"obsidian: true\n"+
		"---\n![a](pics/a.png)\n正文\n")
	writeBytes(filepath.Join(root, "work", "pics", "a.png"), []byte("png"), 0o666)
	writeNote(t, root, "raw.md", "随便写\n")
	mkdirIn(t, root, "archive")
	s := startWith(t, root)
	list := listed(t, s)
	req := findNote(t, list, "work/req.md")
	raw := findNote(t, list, "raw.md")
	events := captureWatch(s)
	pathsBefore, _ := snapshotServiceIndex(s)

	res := s.MoveItems(moveOf(s, "archive", noteItem(req), noteItem(raw)))
	if !res.OK || res.Op != "" {
		t.Fatalf("MoveItems() = %+v, want ok", res)
	}
	data := res.Data.(MoveItemsData)
	if len(data.Moved) != 2 {
		t.Fatalf("moved = %+v, want 2", data.Moved)
	}
	byFrom := map[string]MovedItem{}
	for _, item := range data.Moved {
		byFrom[item.From] = item
	}
	movedReq := byFrom["work/req.md"]
	if movedReq.Kind != "note" || movedReq.ID != "n1" || movedReq.To != "archive/req.md" || movedReq.NoOp || movedReq.Note == nil {
		t.Fatalf("moved req = %+v", movedReq)
	}
	if movedReq.Note.Path != "archive/req.md" || movedReq.Note.Title != "req" || movedReq.Note.Body != "![a](../work/pics/a.png)\n正文\n" {
		t.Errorf("moved req note = %+v", movedReq.Note)
	}
	if !movedReq.Note.Updated.Equal(req.Updated) || !slices.Equal(movedReq.Note.Tags, req.Tags) {
		t.Errorf("moved req updated/tags = %v/%v, want %v/%v", movedReq.Note.Updated, movedReq.Note.Tags, req.Updated, req.Tags)
	}
	if _, err := os.Stat(filepath.Join(root, "work", "req.md")); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("old req path still exists: %v", err)
	}
	reqDisk := readFile(t, filepath.Join(root, "archive", "req.md"))
	for _, want := range []string{"id: n1", "obsidian: true", "tags:", "![a](../work/pics/a.png)"} {
		if !strings.Contains(reqDisk, want) {
			t.Errorf("moved req disk missing %q:\n%s", want, reqDisk)
		}
	}

	derived := note.DerivedID("raw.md")
	movedRaw := byFrom["raw.md"]
	if movedRaw.ID != derived || movedRaw.To != "archive/raw.md" || movedRaw.Note == nil || movedRaw.Note.ID != derived {
		t.Fatalf("moved raw = %+v, want derived id %s", movedRaw, derived)
	}
	rawDisk := readFile(t, filepath.Join(root, "archive", "raw.md"))
	if !strings.Contains(rawDisk, "id: "+derived) || !strings.HasSuffix(rawDisk, "---\n随便写\n") {
		t.Errorf("raw disk not pinned:\n%s", rawDisk)
	}

	paths, seen := snapshotServiceIndex(s)
	if len(pathsBefore) != 2 || !slices.Equal(paths["n1"], []string{"archive/req.md"}) || !slices.Equal(paths[derived], []string{"archive/raw.md"}) {
		t.Errorf("index paths after move = %v", paths)
	}
	if _, ok := seen["work/req.md"]; ok {
		t.Error("old req path remains in seen")
	}
	if _, ok := seen["archive/raw.md"]; !ok {
		t.Error("new raw path missing from seen")
	}
	reloaded := listed(t, s)
	gotReq := findNote(t, reloaded, "archive/req.md")
	gotRaw := findNote(t, reloaded, "archive/raw.md")
	if gotReq.ID != "n1" || gotRaw.ID != derived {
		t.Errorf("reload ids = %q/%q, want n1/%s", gotReq.ID, gotRaw.ID, derived)
	}
	s.pollWatch()
	if len(*events) != 0 {
		t.Errorf("own move emitted watch events: %+v", *events)
	}

	// 同目录移动不写盘、不改索引，只报告无需移动。
	oldDisk := readFile(t, filepath.Join(root, "archive", "req.md"))
	noop := s.MoveItems(moveOf(s, "archive", noteItem(gotReq)))
	if !noop.OK {
		t.Fatalf("MoveItems(noop) = %+v", noop)
	}
	noopData := noop.Data.(MoveItemsData)
	if len(noopData.Moved) != 1 || !noopData.Moved[0].NoOp || noopData.Moved[0].From != "archive/req.md" || noopData.Moved[0].To != "archive/req.md" {
		t.Fatalf("noop moved = %+v", noopData.Moved)
	}
	if got := readFile(t, filepath.Join(root, "archive", "req.md")); got != oldDisk {
		t.Error("noop move changed disk bytes")
	}
}

func TestMoveItemsRejectsConflictsChangesAndUnsafeReferences(t *testing.T) {
	t.Run("conflict blocks the whole batch", func(t *testing.T) {
		root := t.TempDir()
		writeNote(t, root, "work/a.md", "---\nid: a1\n---\n甲\n")
		writeNote(t, root, "work/b.md", "---\nid: b2\n---\n乙\n")
		writeNote(t, root, "archive/b.md", "---\nid: x9\n---\n占位\n")
		s := startWith(t, root)
		list := listed(t, s)
		a := findNote(t, list, "work/a.md")
		b := findNote(t, list, "work/b.md")
		pathsBefore, seenBefore := snapshotServiceIndex(s)
		aBefore := readFile(t, filepath.Join(root, "work", "a.md"))

		res := s.MoveItems(moveOf(s, "archive", noteItem(a), noteItem(b)))
		if res.OK || res.Code != 1005 || res.Op != "MoveItems" || res.Detail != "archive/b.md" {
			t.Fatalf("MoveItems() = %+v, want 1005 detail archive/b.md", res)
		}
		if readFile(t, filepath.Join(root, "work", "a.md")) != aBefore || readFile(t, filepath.Join(root, "archive", "b.md")) != "---\nid: x9\n---\n占位\n" {
			t.Error("conflict move changed files")
		}
		assertServiceIndexUnchanged(t, s, pathsBefore, seenBefore)
	})

	t.Run("batch internal same-name conflict", func(t *testing.T) {
		root := t.TempDir()
		writeNote(t, root, "a/dup.md", "---\nid: d1\n---\n一\n")
		writeNote(t, root, "b/dup.md", "---\nid: d2\n---\n二\n")
		mkdirIn(t, root, "archive")
		s := startWith(t, root)
		list := listed(t, s)
		res := s.MoveItems(moveOf(s, "archive", noteItem(findNote(t, list, "a/dup.md")), noteItem(findNote(t, list, "b/dup.md"))))
		if res.OK || res.Code != 1005 || res.Detail != "archive/dup.md" {
			t.Fatalf("MoveItems() = %+v, want 1005 detail archive/dup.md", res)
		}
		if _, err := os.Stat(filepath.Join(root, "archive", "dup.md")); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("conflict created target: %v", err)
		}
		if _, err := os.Stat(filepath.Join(root, "a", "dup.md")); err != nil {
			t.Errorf("source moved on conflict: %v", err)
		}
	})

	t.Run("external change in batch blocks everything with 2004", func(t *testing.T) {
		root := t.TempDir()
		writeNote(t, root, "work/a.md", "---\nid: a1\n---\n甲\n")
		writeNote(t, root, "work/b.md", "---\nid: b2\n---\n乙\n")
		mkdirIn(t, root, "archive")
		s := startWith(t, root)
		list := listed(t, s)
		a := findNote(t, list, "work/a.md")
		b := findNote(t, list, "work/b.md")
		writeNote(t, root, "work/b.md", "---\nid: b2\n---\n乙被改\n")
		res := s.MoveItems(moveOf(s, "archive", noteItem(a), noteItem(b)))
		if res.OK || res.Code != 2004 {
			t.Fatalf("MoveItems(changed) = %+v, want 2004", res)
		}
		if _, err := os.Stat(filepath.Join(root, "work", "a.md")); err != nil {
			t.Errorf("a was moved despite 2004: %v", err)
		}
		if got := readFile(t, filepath.Join(root, "work", "b.md")); !strings.Contains(got, "乙被改") {
			t.Errorf("external content lost: %q", got)
		}
	})

	t.Run("transaction failure rolls back with 2007", func(t *testing.T) {
		root := t.TempDir()
		writeNote(t, root, "work/a.md", "---\nid: a1\n---\n甲\n")
		writeNote(t, root, "work/b.md", "---\nid: b2\n---\n乙\n")
		mkdirIn(t, root, "archive")
		s := startWith(t, root)
		list := listed(t, s)
		pathsBefore, seenBefore := snapshotServiceIndex(s)
		oldSync := testSync
		t.Cleanup(func() { testSync = oldSync })
		testSync = func(step string) {
			if step == "MoveItems:before-commit" {
				if err := os.Rename(filepath.Join(root, "archive"), filepath.Join(root, "archive-away")); err != nil {
					t.Fatal(err)
				}
			}
		}
		res := s.MoveItems(moveOf(s, "archive", noteItem(findNote(t, list, "work/a.md")), noteItem(findNote(t, list, "work/b.md"))))
		if res.OK || res.Code != 2007 || res.Op != "MoveItems" || res.Data != nil {
			t.Fatalf("MoveItems() = %+v, want 2007", res)
		}
		if readFile(t, filepath.Join(root, "work", "a.md")) != "---\nid: a1\n---\n甲\n" ||
			readFile(t, filepath.Join(root, "work", "b.md")) != "---\nid: b2\n---\n乙\n" {
			t.Error("rolled-back move changed sources")
		}
		assertServiceIndexUnchanged(t, s, pathsBefore, seenBefore)
		assertDirsEmpty(t, root, library.StagedDir, library.JournalDir)
	})

	t.Run("unsafe relative reference blocks with 1007", func(t *testing.T) {
		root := t.TempDir()
		writeNote(t, root, "rootnote.md", "![x](../outside.png)\n")
		mkdirIn(t, root, "archive")
		s := startWith(t, root)
		n := findNote(t, listed(t, s), "rootnote.md")
		res := s.MoveItems(moveOf(s, "archive", noteItem(n)))
		if res.OK || res.Code != 1007 || res.Detail != "rootnote.md" {
			t.Fatalf("MoveItems() = %+v, want 1007 detail rootnote.md", res)
		}
		if _, err := os.Stat(filepath.Join(root, "rootnote.md")); err != nil {
			t.Errorf("blocked note disappeared: %v", err)
		}
		if _, err := os.Stat(filepath.Join(root, "archive", "rootnote.md")); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("blocked note was created: %v", err)
		}
	})

	t.Run("stale generation, missing dest and bad shapes", func(t *testing.T) {
		root := t.TempDir()
		writeNote(t, root, "a.md", "---\nid: a1\n---\n甲\n")
		s := startWith(t, root)
		n := findNote(t, listed(t, s), "a.md")
		for name, in := range map[string]MoveItemsInput{
			"stale":     {Gen: genOf(s) + 1, Dest: ".", Items: []ItemTarget{noteItem(n)}},
			"nodest":    {Gen: genOf(s), Dest: "missing", Items: []ItemTarget{noteItem(n)}},
			"appdest":   {Gen: genOf(s), Dest: ".bonbon-notes", Items: []ItemTarget{noteItem(n)}},
			"badtarget": {Gen: genOf(s), Dest: ".", Items: []ItemTarget{{ID: n.ID, Path: n.Path}}},
		} {
			res := s.MoveItems(in)
			if res.OK || res.Code != 1001 {
				t.Errorf("%s: MoveItems() = %+v, want 1001", name, res)
			}
		}
	})
}

func TestMoveItemsFoldersRelocatePinAndMixed(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "work/proj/req.md", "![in](pics/p.png)\n![out](../shared/s.png)\n")
	writeNote(t, root, "work/proj/explicit.md", "---\nid: e1\n---\n显式\n")
	writeBytes(filepath.Join(root, "work", "proj", "pics", "p.png"), []byte("png"), 0o666)
	writeBytes(filepath.Join(root, "work", "shared", "s.png"), []byte("shared"), 0o666)
	writeNote(t, root, "work/top.md", "---\nid: t1\n---\n![p](proj/pics/p.png)\n")
	mkdirIn(t, root, "archive")
	s := startWith(t, root)
	list := listed(t, s)
	top := findNote(t, list, "work/top.md")
	explicitBefore := readFile(t, filepath.Join(root, "work", "proj", "explicit.md"))
	derived := note.DerivedID("work/proj/req.md")
	events := captureWatch(s)

	res := s.MoveItems(moveOf(s, "archive", folderItem("work/proj"), noteItem(top)))
	if !res.OK {
		t.Fatalf("MoveItems() = %+v, want ok", res)
	}
	data := res.Data.(MoveItemsData)
	moved := map[string]MovedItem{}
	var folderIndex int
	for i, item := range data.Moved {
		if item.Kind == "folder" {
			folderIndex = i
		}
		moved[item.From] = item
	}
	folder := moved["work/proj"]
	if folder.Kind != "folder" || folder.To != "archive/proj" {
		t.Fatalf("folder moved = %+v", folder)
	}
	if folderIndex != 0 {
		t.Errorf("folder entry index = %d, want 0 (folders before notes)", folderIndex)
	}
	if _, err := os.Stat(filepath.Join(root, "work", "proj")); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("old folder still exists: %v", err)
	}
	if got := readFile(t, filepath.Join(root, "archive", "proj", "explicit.md")); got != explicitBefore {
		t.Errorf("explicit note rewritten during folder move: %q", got)
	}
	reqMoved := moved["work/proj/req.md"]
	if reqMoved.Kind != "note" || reqMoved.ID != derived || reqMoved.To != "archive/proj/req.md" || reqMoved.Note == nil {
		t.Fatalf("req moved = %+v", reqMoved)
	}
	if reqMoved.Note.Body != "![in](pics/p.png)\n![out](../../work/shared/s.png)\n" {
		t.Errorf("req body = %q", reqMoved.Note.Body)
	}
	reqDisk := readFile(t, filepath.Join(root, "archive", "proj", "req.md"))
	if !strings.Contains(reqDisk, "id: "+derived) {
		t.Errorf("req id not pinned:\n%s", reqDisk)
	}
	topMoved := moved["work/top.md"]
	if topMoved.To != "archive/top.md" || topMoved.Note == nil || topMoved.Note.Body != "![p](proj/pics/p.png)\n" {
		t.Errorf("top moved = %+v", topMoved)
	}

	paths, seen := snapshotServiceIndex(s)
	if !slices.Equal(paths[derived], []string{"archive/proj/req.md"}) || !slices.Equal(paths["e1"], []string{"archive/proj/explicit.md"}) || !slices.Equal(paths["t1"], []string{"archive/top.md"}) {
		t.Errorf("index paths after folder move = %v", paths)
	}
	if _, ok := seen["work/proj/req.md"]; ok {
		t.Error("old inner path remained in seen")
	}
	if _, ok := seen["archive/proj/req.md"]; !ok {
		t.Error("new inner path missing in seen")
	}
	s.pollWatch()
	if len(*events) != 0 {
		t.Errorf("own folder move produced events: %+v", *events)
	}

	// 同父目录移动文件夹报告无需移动，不写盘也不返回夹内笔记。
	noopRoot := listed(t, s)
	noop := s.MoveItems(moveOf(s, "archive", folderItem("archive/proj")))
	if !noop.OK {
		t.Fatalf("MoveItems(folder noop) = %+v", noop)
	}
	noopData := noop.Data.(MoveItemsData)
	if len(noopData.Moved) != 1 || !noopData.Moved[0].NoOp || noopData.Moved[0].Kind != "folder" || noopData.Moved[0].To != "archive/proj" {
		t.Errorf("folder noop moved = %+v", noopData.Moved)
	}
	if len(noopRoot) == 0 {
		t.Fatal("reload empty")
	}
}

func TestMoveItemsFolderRejectsExternalRefsCyclesConflictsAndUnsafe(t *testing.T) {
	t.Run("external reference blocks folder move", func(t *testing.T) {
		root := t.TempDir()
		writeNote(t, root, "work/proj/a.md", "---\nid: a1\n---\n正文\n")
		writeBytes(filepath.Join(root, "work", "proj", "pic.png"), []byte("png"), 0o666)
		writeNote(t, root, "outside.md", "![p](work/proj/pic.png)\n")
		mkdirIn(t, root, "archive")
		s := startWith(t, root)
		listed(t, s)
		res := s.MoveItems(moveOf(s, "archive", folderItem("work/proj")))
		if res.OK || res.Code != 1007 || res.Detail != "outside.md" {
			t.Fatalf("MoveItems() = %+v, want 1007 detail outside.md", res)
		}
		if _, err := os.Stat(filepath.Join(root, "work", "proj")); err != nil {
			t.Errorf("blocked folder moved: %v", err)
		}
	})

	t.Run("self descendant app conflict and missing", func(t *testing.T) {
		root := t.TempDir()
		writeNote(t, root, "work/proj/a.md", "---\nid: a1\n---\n正文\n")
		mkdirIn(t, root, "archive")
		writeNote(t, root, "archive/proj.md", "not dir")
		s := startWith(t, root)
		listed(t, s)
		fp := folderPrint(s, "work/proj")
		for name, in := range map[string]MoveItemsInput{
			"self":       {Gen: genOf(s), Dest: "work/proj", Items: []ItemTarget{{Kind: "folder", Path: "work/proj", Fingerprint: fp}}},
			"descendant": {Gen: genOf(s), Dest: "work/proj/sub", Items: []ItemTarget{{Kind: "folder", Path: "work/proj", Fingerprint: fp}}},
			"app":        {Gen: genOf(s), Dest: ".bonbon-notes", Items: []ItemTarget{{Kind: "folder", Path: "work/proj", Fingerprint: fp}}},
			"missing":    {Gen: genOf(s), Dest: "missing", Items: []ItemTarget{{Kind: "folder", Path: "work/proj", Fingerprint: fp}}},
			"no print":   {Gen: genOf(s), Dest: "archive", Items: []ItemTarget{folderItem("work/proj")}},
		} {
			res := s.MoveItems(in)
			if res.OK || res.Code != 1001 {
				t.Errorf("%s: MoveItems() = %+v, want 1001", name, res)
			}
		}
		mkdirIn(t, root, "archive/proj")
		res := s.MoveItems(moveOf(s, "archive", folderItem("work/proj")))
		if res.OK || res.Code != 1005 || res.Detail != "archive/proj" {
			t.Fatalf("MoveItems(conflict) = %+v, want 1005 detail archive/proj", res)
		}
		if _, err := os.Stat(filepath.Join(root, "work", "proj")); err != nil {
			t.Errorf("conflict moved folder: %v", err)
		}
	})
}

func TestPrecheckAndMoveMergeParentChildAndDuplicateTargets(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "work/proj/sub/a.md", "---\nid: a1\n---\n![p](pic.png)\n")
	writeBytes(filepath.Join(root, "work", "proj", "sub", "pic.png"), []byte("png"), 0o666)
	writeNote(t, root, "work/other.md", "---\nid: o1\n---\n其他\n")
	mkdirIn(t, root, "dest")
	s := startWith(t, root)
	list := listed(t, s)
	nested := findNote(t, list, "work/proj/sub/a.md")
	other := findNote(t, list, "work/other.md")

	// 父文件夹、子文件夹、夹内笔记与重复笔记一起选：只保留父文件夹，夹内笔记不重复列出。
	data := precheckData(t, s, precheckOf(s, "move", "dest",
		folderItem("work/proj"), folderItem("work/proj/sub"), noteItem(nested), noteItem(nested), noteItem(other)))
	if len(data.Items) != 2 {
		t.Fatalf("precheck items = %+v, want folder + other note", data.Items)
	}
	if data.Items[0].Kind != "folder" || data.Items[0].Path != "work/proj" || data.Items[0].Target != "dest/proj" || data.Items[0].Notes != 1 {
		t.Errorf("folder precheck = %+v", data.Items[0])
	}
	if data.Items[1].Kind != "note" || data.Items[1].Path != "work/other.md" || data.Items[1].Target != "dest/other.md" {
		t.Errorf("other precheck = %+v", data.Items[1])
	}
	for _, item := range data.Items {
		if item.Path == "work/proj/sub" || item.Path == "work/proj/sub/a.md" {
			t.Errorf("nested selection not merged: %+v", item)
		}
	}

	// 同一笔记重复选择但版本证据不一致：整批按 1001 拒绝。
	mismatch := noteItem(other)
	mismatch.BaseMTime++
	for name, items := range map[string][]ItemTarget{
		"precheck mismatch": {noteItem(other), mismatch},
		"move mismatch":     {noteItem(other), mismatch},
	} {
		if name == "precheck mismatch" {
			res := s.PrecheckItems(precheckOf(s, "move", "dest", items...))
			if res.OK || res.Code != 1001 {
				t.Errorf("%s = %+v, want 1001", name, res)
			}
			continue
		}
		res := s.MoveItems(moveOf(s, "dest", items...))
		if res.OK || res.Code != 1001 {
			t.Errorf("%s = %+v, want 1001", name, res)
		}
	}

	// 重复目标归并后只执行一次；父子重叠只移动父文件夹，夹内笔记随夹一次返回。
	res := s.MoveItems(moveOf(s, "dest",
		folderItem("work/proj"), folderItem("work/proj/sub"), noteItem(nested), noteItem(nested), noteItem(other)))
	if !res.OK {
		t.Fatalf("MoveItems() = %+v, want ok", res)
	}
	moved := res.Data.(MoveItemsData).Moved
	if len(moved) != 3 {
		t.Fatalf("moved = %+v, want folder + inner note + other note", moved)
	}
	if moved[0].Kind != "folder" || moved[0].From != "work/proj" || moved[0].To != "dest/proj" {
		t.Errorf("moved folder = %+v", moved[0])
	}
	inner := moved[1]
	if inner.Kind != "note" || inner.ID != "a1" || inner.From != "work/proj/sub/a.md" || inner.To != "dest/proj/sub/a.md" || inner.Note == nil {
		t.Errorf("moved inner = %+v", inner)
	}
	if moved[2].Kind != "note" || moved[2].To != "dest/other.md" {
		t.Errorf("moved other = %+v", moved[2])
	}
	if _, err := os.Stat(filepath.Join(root, "work", "proj")); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("old parent folder still exists: %v", err)
	}
	if got := readFile(t, filepath.Join(root, "dest", "proj", "sub", "a.md")); !strings.Contains(got, "id: a1") || !strings.Contains(got, "![p](pic.png)") {
		t.Errorf("inner note not moved intact:\n%s", got)
	}
}

func TestMoveItemsFolderRegistersUnindexedExternalNote(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "work/proj/keep.md", "---\nid: k1\n---\n保留\n")
	mkdirIn(t, root, "archive")
	s := startWith(t, root)
	listed(t, s)
	events := captureWatch(s)
	writeNote(t, root, "work/proj/new.md", "新笔记\n")
	derived := note.DerivedID("work/proj/new.md")
	fp := folderPrint(s, "work/proj")

	res := s.MoveItems(MoveItemsInput{Gen: genOf(s), Dest: "archive", Items: []ItemTarget{{Kind: "folder", Path: "work/proj", Fingerprint: fp}}})
	if !res.OK {
		t.Fatalf("MoveItems() = %+v", res)
	}
	data := res.Data.(MoveItemsData)
	var moved *MovedItem
	for i := range data.Moved {
		item := data.Moved[i]
		if item.From == "work/proj/new.md" {
			moved = &item
			break
		}
	}
	if moved == nil || moved.ID != derived || moved.To != "archive/proj/new.md" || moved.Note == nil {
		t.Fatalf("unindexed moved = %+v, want id %s at archive/proj/new.md", moved, derived)
	}
	saved := s.SaveBody(saveOf(s, *moved.Note, "保存后\n"))
	if !saved.OK {
		t.Fatalf("SaveBody(unindexed moved) = %+v", saved)
	}
	paths, _ := snapshotServiceIndex(s)
	if !slices.Contains(paths[derived], "archive/proj/new.md") {
		t.Errorf("index after move = %v, want %s at archive/proj/new.md", paths, derived)
	}
	s.pollWatch()
	if len(*events) != 0 {
		t.Errorf("move of unindexed note emitted events: %+v", *events)
	}
}

func TestMoveItemsFolderFingerprintMismatchAndRescanBlock(t *testing.T) {
	t.Run("replaced folder fingerprint mismatch", func(t *testing.T) {
		root := t.TempDir()
		writeNote(t, root, "work/proj/req.md", "---\nid: r1\n---\n正文\n")
		mkdirIn(t, root, "archive")
		s := startWith(t, root)
		listed(t, s)
		fp := folderPrint(s, "work/proj")
		if err := os.RemoveAll(filepath.Join(root, "work", "proj")); err != nil {
			t.Fatal(err)
		}
		writeNote(t, root, "work/proj/req.md", "---\nid: r1\n---\n正文\n")
		res := s.MoveItems(MoveItemsInput{Gen: genOf(s), Dest: "archive", Items: []ItemTarget{{Kind: "folder", Path: "work/proj", Fingerprint: fp}}})
		if res.OK || res.Code != 2004 || res.Detail != "work/proj" {
			t.Fatalf("MoveItems(replaced) = %+v, want 2004 detail work/proj", res)
		}
		if _, err := os.Stat(filepath.Join(root, "work", "proj", "req.md")); err != nil {
			t.Errorf("replaced folder changed: %v", err)
		}
		if _, err := os.Stat(filepath.Join(root, "archive", "proj")); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("replaced folder was moved: %v", err)
		}
	})

	t.Run("external file added before directory rename blocks move", func(t *testing.T) {
		root := t.TempDir()
		writeNote(t, root, "work/proj/req.md", "原始正文\n")
		mkdirIn(t, root, "archive")
		s := startWith(t, root)
		listed(t, s)
		events := captureWatch(s)
		pathsBefore, seenBefore := snapshotServiceIndex(s)
		fp := folderPrint(s, "work/proj")
		oldSync := testSync
		t.Cleanup(func() { testSync = oldSync })
		fired := false
		testSync = func(step string) {
			if step != "MoveItems:before-rename-check" || fired {
				return
			}
			fired = true
			writeBytes(filepath.Join(root, "work", "proj", "extra.txt"), []byte("external"), 0o666)
		}
		res := s.MoveItems(MoveItemsInput{Gen: genOf(s), Dest: "archive", Items: []ItemTarget{{Kind: "folder", Path: "work/proj", Fingerprint: fp}}})
		if !fired {
			t.Fatal("sync point MoveItems:before-rename-check was not hit")
		}
		if res.OK || res.Code != 2004 || res.Detail != "work/proj" {
			t.Fatalf("MoveItems(rescan) = %+v, want 2004 detail work/proj", res)
		}
		if _, err := os.Stat(filepath.Join(root, "work", "proj", "req.md")); err != nil {
			t.Errorf("folder changed after rescan block: %v", err)
		}
		if got := readFile(t, filepath.Join(root, "work", "proj", "extra.txt")); got != "external" {
			t.Errorf("external file lost: %q", got)
		}
		if _, err := os.Stat(filepath.Join(root, "archive", "proj")); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("folder moved after rescan block: %v", err)
		}
		if got := readFile(t, filepath.Join(root, "work", "proj", "req.md")); got != "原始正文\n" {
			t.Errorf("id pinned before rescan block: %q", got)
		}
		assertServiceIndexUnchanged(t, s, pathsBefore, seenBefore)
		assertDirsEmpty(t, root, library.StagedDir, library.JournalDir)
		s.pollWatch()
		if len(*events) != 0 {
			t.Errorf("blocked rescan emitted events: %+v", *events)
		}
	})
}

func TestPrecheckItemsRejectsConflictingDuplicateFolderFingerprints(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "work/proj/req.md", "---\nid: r1\n---\n正文\n")
	mkdirIn(t, root, "archive")
	s := startWith(t, root)
	listed(t, s)
	fp := folderPrint(s, "work/proj")
	pathsBefore, seenBefore := snapshotServiceIndex(s)
	filesBefore := notePaths(t, root)
	dirsBefore := readDirs(t, root)

	for name, items := range map[string][]ItemTarget{
		"empty and nonempty": {
			{Kind: "folder", Path: "work/proj"},
			{Kind: "folder", Path: "work/proj", Fingerprint: fp},
		},
		"different nonempty": {
			{Kind: "folder", Path: "work/proj", Fingerprint: fp},
			{Kind: "folder", Path: "work/proj", Fingerprint: fp + "-stale"},
		},
	} {
		res := s.PrecheckItems(precheckOf(s, "copy", "archive", items...))
		if res.OK || res.Code != 1001 || res.Op != "PrecheckItems" {
			t.Errorf("%s: PrecheckItems() = %+v, want 1001", name, res)
		}
	}

	for name, items := range map[string][]ItemTarget{
		"both empty": {
			{Kind: "folder", Path: "work/proj"},
			{Kind: "folder", Path: "work/proj"},
		},
		"same nonempty": {
			{Kind: "folder", Path: "work/proj", Fingerprint: fp},
			{Kind: "folder", Path: "work/proj", Fingerprint: fp},
		},
	} {
		data := precheckData(t, s, precheckOf(s, "copy", "archive", items...))
		if len(data.Items) != 1 || data.Items[0].Path != "work/proj" || data.Items[0].Fingerprint != fp {
			t.Errorf("%s: precheck items = %+v, want one folder with fingerprint %s", name, data.Items, fp)
		}
	}

	if got := notePaths(t, root); !slices.Equal(got, filesBefore) {
		t.Errorf("precheck changed note files: %v -> %v", filesBefore, got)
	}
	if got := readDirs(t, root); !slices.Equal(got, dirsBefore) {
		t.Errorf("precheck changed dirs: %v -> %v", dirsBefore, got)
	}
	assertServiceIndexUnchanged(t, s, pathsBefore, seenBefore)
}

func TestMoveItemsRejectsConflictingDuplicateFolderFingerprints(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "work/proj/req.md", "原始正文\n")
	mkdirIn(t, root, "archive")
	s := startWith(t, root)
	listed(t, s)
	events := captureWatch(s)
	fp := folderPrint(s, "work/proj")
	pathsBefore, seenBefore := snapshotServiceIndex(s)

	res := s.MoveItems(MoveItemsInput{Gen: genOf(s), Dest: "archive", Items: []ItemTarget{
		{Kind: "folder", Path: "work/proj", Fingerprint: fp},
		{Kind: "folder", Path: "work/proj", Fingerprint: fp + "-stale"},
	}})
	if res.OK || res.Code != 1001 || res.Op != "MoveItems" {
		t.Fatalf("MoveItems(conflicting duplicate folder) = %+v, want 1001", res)
	}
	if got := readFile(t, filepath.Join(root, "work", "proj", "req.md")); got != "原始正文\n" {
		t.Errorf("folder note changed on rejected move: %q", got)
	}
	if _, err := os.Stat(filepath.Join(root, "archive", "proj")); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("folder moved despite conflicting duplicate evidence: %v", err)
	}
	assertServiceIndexUnchanged(t, s, pathsBefore, seenBefore)
	assertDirsEmpty(t, root, library.StagedDir, library.JournalDir)
	s.pollWatch()
	if len(*events) != 0 {
		t.Errorf("rejected move emitted events: %+v", *events)
	}
}

func TestMoveItemsMultipleFoldersMidwayFailureRollsBack(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "work/one/a.md", "---\nid: a1\n---\n甲\n")
	writeNote(t, root, "work/two/b.md", "---\nid: b1\n---\n乙\n")
	mkdirIn(t, root, "dest")
	s := startWith(t, root)
	listed(t, s)
	events := captureWatch(s)
	pathsBefore, seenBefore := snapshotServiceIndex(s)
	fpOne := folderPrint(s, "work/one")
	fpTwo := folderPrint(s, "work/two")
	oldMove := moveDir
	t.Cleanup(func() { moveDir = oldMove })
	calls := 0
	moveDir = func(oldpath, newpath string) error {
		calls++
		if calls == 2 {
			return errors.New("boom")
		}
		return oldMove(oldpath, newpath)
	}
	res := s.MoveItems(MoveItemsInput{Gen: genOf(s), Dest: "dest", Items: []ItemTarget{
		{Kind: "folder", Path: "work/one", Fingerprint: fpOne},
		{Kind: "folder", Path: "work/two", Fingerprint: fpTwo},
	}})
	if res.OK || res.Code != 2007 || res.Op != "MoveItems" {
		t.Fatalf("MoveItems(midway) = %+v, want 2007", res)
	}
	if calls < 3 {
		t.Errorf("moveDir calls = %d, want failure + reverse rollback", calls)
	}
	if _, err := os.Stat(filepath.Join(root, "work", "one", "a.md")); err != nil {
		t.Errorf("first folder not rolled back: %v", err)
	}
	if _, err := os.Stat(filepath.Join(root, "work", "two", "b.md")); err != nil {
		t.Errorf("second folder changed: %v", err)
	}
	for _, rel := range []string{"dest/one", "dest/two"} {
		if _, err := os.Stat(filepath.Join(root, filepath.FromSlash(rel))); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("%s exists after rollback: %v", rel, err)
		}
	}
	assertServiceIndexUnchanged(t, s, pathsBefore, seenBefore)
	assertDirsEmpty(t, root, library.StagedDir, library.JournalDir)
	s.pollWatch()
	if len(*events) != 0 {
		t.Errorf("midway rollback emitted events: %+v", *events)
	}
}

func TestMoveItemsFolderDeterministicFailureRollsBackOrReports2008(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "work/proj/req.md", "![a](pics/p.png)\n")
	writeBytes(filepath.Join(root, "work", "proj", "pics", "p.png"), []byte("png"), 0o666)
	mkdirIn(t, root, "archive")
	writeNote(t, root, "top.md", "---\nid: t1\n---\n顶层\n")
	s := startWith(t, root)
	list := listed(t, s)
	pathsBefore, seenBefore := snapshotServiceIndex(s)

	oldSync := testSync
	t.Cleanup(func() { testSync = oldSync })
	fired := false
	testSync = func(step string) {
		if step != "MoveItems:before-commit" || fired {
			return
		}
		fired = true
		// 夹内笔记的新路径被外部改写：事务按目标变更拒绝，目录必须改回。
		writeNote(t, root, "archive/proj/req.md", "![a](pics/p.png)\n被外部改了\n")
	}
	res := s.MoveItems(moveOf(s, "archive", folderItem("work/proj"), noteItem(findNote(t, list, "top.md"))))
	if !fired {
		t.Fatal("sync point MoveItems:before-commit was not hit")
	}
	if res.OK || res.Code != 2004 || res.Op != "MoveItems" {
		t.Fatalf("MoveItems() = %+v, want 2004", res)
	}
	if _, err := os.Stat(filepath.Join(root, "work", "proj", "req.md")); err != nil {
		t.Errorf("folder not moved back: %v", err)
	}
	if got := readFile(t, filepath.Join(root, "work", "proj", "req.md")); !strings.Contains(got, "被外部改了") {
		t.Errorf("external content not preserved: %q", got)
	}
	if _, err := os.Stat(filepath.Join(root, "archive", "proj")); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("folder still at new path: %v", err)
	}
	if _, err := os.Stat(filepath.Join(root, "top.md")); err != nil {
		t.Errorf("top note moved despite failed batch: %v", err)
	}
	assertServiceIndexUnchanged(t, s, pathsBefore, seenBefore)
	assertDirsEmpty(t, root, library.StagedDir, library.JournalDir)

	// 改回也失败：返回 2008 并保留现场与外部阻塞物。
	root2 := t.TempDir()
	writeNote(t, root2, "work/proj/req.md", "![a](pics/p.png)\n")
	writeBytes(filepath.Join(root2, "work", "proj", "pics", "p.png"), []byte("png"), 0o666)
	mkdirIn(t, root2, "archive")
	s2 := startWith(t, root2)
	list2 := listed(t, s2)
	fired = false
	testSync = func(step string) {
		if step != "MoveItems:before-commit" || fired {
			return
		}
		fired = true
		writeNote(t, root2, "archive/proj/req.md", "![a](pics/p.png)\n被外部改了\n")
		if err := os.Mkdir(filepath.Join(root2, "work", "proj"), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(root2, "work", "proj", "blocker.txt"), []byte("blocker"), 0o666); err != nil {
			t.Fatal(err)
		}
	}
	res2 := s2.MoveItems(moveOf(s2, "archive", folderItem("work/proj")))
	if res2.OK || res2.Code != 2008 || res2.Detail != "archive/proj" {
		t.Fatalf("MoveItems(rollback blocked) = %+v, want 2008 detail archive/proj", res2)
	}
	if _, err := os.Stat(filepath.Join(root2, "work", "proj", "blocker.txt")); err != nil {
		t.Errorf("external blocker was removed: %v", err)
	}
	if _, err := os.Stat(filepath.Join(root2, "archive", "proj", "req.md")); err != nil {
		t.Errorf("moved folder not kept for recovery: %v", err)
	}
	_ = list2
}
