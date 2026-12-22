package service

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"tangzhi/internal/library"
	"tangzhi/internal/note"
	"tangzhi/internal/txn"
)

func renameOf(s *Service, path, name string) RenameFolderInput {
	fingerprint := folderPrint(s, path)
	if fingerprint == "" {
		fingerprint = "missing-folder-fingerprint"
	}
	return RenameFolderInput{Path: path, Name: name, Fingerprint: fingerprint, Gen: genOf(s)}
}

func TestRenameFolderPinsIDsUpdatesIndexAndKeepsRefs(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "work/proj/req.md", "![in](pics/p.png)\n![out](../shared/s.png)\n")
	writeNote(t, root, "work/proj/explicit.md", "---\nid: e1\n---\n显式\n")
	writeBytes(filepath.Join(root, "work", "proj", "pics", "p.png"), []byte("png"), 0o666)
	writeBytes(filepath.Join(root, "work", "shared", "s.png"), []byte("shared"), 0o666)
	s := startWith(t, root)
	list := listed(t, s)
	req := findNote(t, list, "work/proj/req.md")
	derived := note.DerivedID("work/proj/req.md")
	explicitBefore := readFile(t, filepath.Join(root, "work", "proj", "explicit.md"))
	events := captureWatch(s)

	res := s.RenameFolder(renameOf(s, "work/proj", "proj2"))
	if !res.OK || res.Op != "" {
		t.Fatalf("RenameFolder() = %+v, want ok", res)
	}
	data := res.Data.(RenameFolderData)
	if len(data.Moved) != 3 {
		t.Fatalf("moved = %+v, want folder + 2 notes", data.Moved)
	}
	folder := data.Moved[0]
	if folder.Kind != "folder" || folder.From != "work/proj" || folder.To != "work/proj2" {
		t.Fatalf("folder moved = %+v", folder)
	}
	moved := map[string]MovedItem{}
	for _, item := range data.Moved[1:] {
		moved[item.From] = item
	}
	reqMoved := moved["work/proj/req.md"]
	if reqMoved.Kind != "note" || reqMoved.ID != derived || reqMoved.To != "work/proj2/req.md" || reqMoved.Note == nil {
		t.Fatalf("req moved = %+v, want id %s at work/proj2/req.md", reqMoved, derived)
	}
	if reqMoved.Note.Body != req.Body || !reqMoved.Note.Updated.Equal(req.Updated) {
		t.Errorf("req body/updated = %q/%v, want %q/%v", reqMoved.Note.Body, reqMoved.Note.Updated, req.Body, req.Updated)
	}
	reqDisk := readFile(t, filepath.Join(root, "work", "proj2", "req.md"))
	if !strings.Contains(reqDisk, "id: "+derived) || !strings.Contains(reqDisk, "![in](pics/p.png)\n![out](../shared/s.png)") {
		t.Errorf("req disk not pinned or refs changed:\n%s", reqDisk)
	}
	if got := readFile(t, filepath.Join(root, "work", "proj2", "explicit.md")); got != explicitBefore {
		t.Errorf("explicit note rewritten during rename: %q", got)
	}
	if _, err := os.Stat(filepath.Join(root, "work", "proj")); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("old folder still exists: %v", err)
	}
	if info, err := os.Stat(filepath.Join(root, "work", "proj2", "req.md")); err != nil {
		t.Errorf("new req missing: %v", err)
	} else if reqMoved.Note.MTime != info.ModTime().UnixMilli() {
		t.Errorf("req mtime = %d, want %d", reqMoved.Note.MTime, info.ModTime().UnixMilli())
	}

	paths, seen := snapshotServiceIndex(s)
	if !slices.Equal(paths[derived], []string{"work/proj2/req.md"}) || !slices.Equal(paths["e1"], []string{"work/proj2/explicit.md"}) {
		t.Errorf("index paths after rename = %v", paths)
	}
	if _, ok := seen["work/proj/req.md"]; ok {
		t.Error("old inner path remained in seen")
	}
	if _, ok := seen["work/proj2/req.md"]; !ok {
		t.Error("new inner path missing from seen")
	}
	s.pollWatch()
	if len(*events) != 0 {
		t.Errorf("own rename emitted events: %+v", *events)
	}

	// 同名/只差大小写视为无需重命名，不改盘也不返回夹内笔记。
	beforeDisk := readFile(t, filepath.Join(root, "work", "proj2", "req.md"))
	for _, name := range []string{"proj2", "PROJ2"} {
		noop := s.RenameFolder(renameOf(s, "work/proj2", name))
		if !noop.OK {
			t.Fatalf("RenameFolder(%q) = %+v", name, noop)
		}
		noopData := noop.Data.(RenameFolderData)
		if len(noopData.Moved) != 1 || noopData.Moved[0].Kind != "folder" || !noopData.Moved[0].NoOp || noopData.Moved[0].From != "work/proj2" || noopData.Moved[0].To != "work/proj2" {
			t.Errorf("RenameFolder(%q) moved = %+v", name, noopData.Moved)
		}
		if got := readFile(t, filepath.Join(root, "work", "proj2", "req.md")); got != beforeDisk {
			t.Error("noop rename changed disk")
		}
	}
}

func TestRenameFolderRejectsConflictsBadNamesUnsafeAndExternalRefs(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "work/proj/req.md", "---\nid: r1\n---\n正文\n")
	writeNote(t, root, "work/proj/pic.png", "not md")
	mkdirIn(t, root, "work/other", "temp")
	s := startWith(t, root)
	listed(t, s)

	for name, in := range map[string]RenameFolderInput{
		"empty name": {Path: "work/proj", Name: "  ", Gen: genOf(s)},
		"long name":  {Path: "work/proj", Name: strings.Repeat("长", 81), Gen: genOf(s)},
	} {
		res := s.RenameFolder(in)
		want := 1003
		if name == "empty name" {
			want = 1002
		}
		if res.OK || res.Code != want || res.Op != "RenameFolder" {
			t.Errorf("%s: RenameFolder() = %+v, want %d", name, res, want)
		}
	}
	for name, in := range map[string]RenameFolderInput{
		"missing":   renameOf(s, "work/nope", "x"),
		"root":      renameOf(s, ".", "x"),
		"app path":  renameOf(s, ".bonbon-notes", "x"),
		"stale gen": func() RenameFolderInput { in := renameOf(s, "work/proj", "x"); in.Gen = genOf(s) + 1; return in }(),
		"no print":  {Path: "work/proj", Name: "x", Gen: genOf(s)},
	} {
		res := s.RenameFolder(in)
		if res.OK || res.Code != 1001 {
			t.Errorf("%s: RenameFolder() = %+v, want 1001", name, res)
		}
	}
	res := s.RenameFolder(renameOf(s, "work/proj", "other"))
	if res.OK || res.Code != 1005 || res.Detail != "work/other" {
		t.Fatalf("RenameFolder(conflict) = %+v, want 1005 detail work/other", res)
	}
	res = s.RenameFolder(renameOf(s, "temp", "covers"))
	if res.OK || res.Code != 1005 || res.Detail != "covers" {
		t.Fatalf("RenameFolder(reserved) = %+v, want 1005 detail covers", res)
	}
	if _, err := os.Stat(filepath.Join(root, "work", "proj", "req.md")); err != nil {
		t.Errorf("conflict changed source folder: %v", err)
	}

	writeNote(t, root, "outside.md", "![p](work/proj/pic.png)\n")
	listed(t, s)
	pathsBefore, seenBefore := snapshotServiceIndex(s)
	res = s.RenameFolder(renameOf(s, "work/proj", "proj2"))
	if res.OK || res.Code != 1007 || res.Detail != "outside.md" {
		t.Fatalf("RenameFolder(external ref) = %+v, want 1007 detail outside.md", res)
	}
	if _, err := os.Stat(filepath.Join(root, "work", "proj")); err != nil {
		t.Errorf("blocked rename changed folder: %v", err)
	}
	assertServiceIndexUnchanged(t, s, pathsBefore, seenBefore)

	// 夹内目录联接按 1006 阻止。
	writeNote(t, root, "work/linkhost/a.md", "---\nid: l1\n---\n正文\n")
	outside := t.TempDir()
	junction := filepath.Join(root, "work", "linkhost", "link")
	if err := exec.Command("cmd", "/c", "mklink", "/J", junction, outside).Run(); err != nil {
		t.Skipf("cannot create junction: %v", err)
	}
	t.Cleanup(func() { _ = os.Remove(junction) })
	listed(t, s)
	res = s.RenameFolder(renameOf(s, "work/linkhost", "renamed"))
	if res.OK || res.Code != 1006 || res.Detail != "work/linkhost" {
		t.Fatalf("RenameFolder(junction folder) = %+v, want 1006 detail work/linkhost", res)
	}
}

func TestRenameFolderRejectsReplacedFolderAndRescansBeforeRename(t *testing.T) {
	t.Run("folder replaced at same path", func(t *testing.T) {
		root := t.TempDir()
		writeNote(t, root, "work/proj/req.md", "---\nid: r1\n---\n正文\n")
		s := startWith(t, root)
		listed(t, s)
		in := renameOf(s, "work/proj", "proj2")
		if err := os.RemoveAll(filepath.Join(root, "work", "proj")); err != nil {
			t.Fatal(err)
		}
		writeNote(t, root, "work/proj/req.md", "---\nid: r1\n---\n正文\n")
		res := s.RenameFolder(in)
		if res.OK || res.Code != 2004 || res.Detail != "work/proj" {
			t.Fatalf("RenameFolder(replaced) = %+v, want 2004 detail work/proj", res)
		}
		if _, err := os.Stat(filepath.Join(root, "work", "proj", "req.md")); err != nil {
			t.Errorf("replaced folder changed: %v", err)
		}
		if _, err := os.Stat(filepath.Join(root, "work", "proj2")); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("replaced folder was renamed: %v", err)
		}
	})

	t.Run("external file added before commit blocks rename", func(t *testing.T) {
		root := t.TempDir()
		writeNote(t, root, "work/proj/req.md", "原始正文\n")
		s := startWith(t, root)
		listed(t, s)
		events := captureWatch(s)
		oldSync := testSync
		t.Cleanup(func() { testSync = oldSync })
		fired := false
		testSync = func(step string) {
			if step != "RenameFolder:before-commit" || fired {
				return
			}
			fired = true
			writeBytes(filepath.Join(root, "work", "proj", "extra.txt"), []byte("external"), 0o666)
		}
		res := s.RenameFolder(renameOf(s, "work/proj", "proj2"))
		if !fired {
			t.Fatal("sync point RenameFolder:before-commit was not hit")
		}
		if res.OK || res.Code != 2004 || res.Detail != "work/proj" {
			t.Fatalf("RenameFolder(rescan) = %+v, want 2004 detail work/proj", res)
		}
		if _, err := os.Stat(filepath.Join(root, "work", "proj", "req.md")); err != nil {
			t.Errorf("folder changed after rescan block: %v", err)
		}
		if got := readFile(t, filepath.Join(root, "work", "proj", "extra.txt")); got != "external" {
			t.Errorf("external file lost: %q", got)
		}
		if _, err := os.Stat(filepath.Join(root, "work", "proj2")); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("folder renamed after rescan block: %v", err)
		}
		if got := readFile(t, filepath.Join(root, "work", "proj", "req.md")); got != "原始正文\n" {
			t.Errorf("id pinned before rescan block: %q", got)
		}
		assertDirsEmpty(t, root, library.StagedDir, library.JournalDir)
		s.pollWatch()
		if len(*events) != 0 {
			t.Errorf("blocked rescan emitted events: %+v", *events)
		}
	})

	t.Run("external file added after id pin before rename blocks rename", func(t *testing.T) {
		root := t.TempDir()
		writeNote(t, root, "work/r/req.md", "原始正文\n")
		s := startWith(t, root)
		listed(t, s)
		events := captureWatch(s)
		oldSync := testSync
		t.Cleanup(func() { testSync = oldSync })
		fired := false
		testSync = func(step string) {
			if step != "RenameFolder:before-rename" || fired {
				return
			}
			fired = true
			writeBytes(filepath.Join(root, "work", "r", "extra.txt"), []byte("external"), 0o666)
		}
		res := s.RenameFolder(renameOf(s, "work/r", "r2"))
		if !fired {
			t.Fatal("sync point RenameFolder:before-rename was not hit")
		}
		if res.OK || res.Code != 2004 || res.Detail != "work/r" {
			t.Fatalf("RenameFolder(pre-rename rescan) = %+v, want 2004 detail work/r", res)
		}
		if _, err := os.Stat(filepath.Join(root, "work", "r", "req.md")); err != nil {
			t.Errorf("folder changed after pre-rename block: %v", err)
		}
		if _, err := os.Stat(filepath.Join(root, "work", "r2")); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("folder renamed after pre-rename block: %v", err)
		}
		if got := readFile(t, filepath.Join(root, "work", "r", "extra.txt")); got != "external" {
			t.Errorf("external file lost: %q", got)
		}
		// 提交固定 id 后的写入已推进自写基线，轮询不能误报外部改动。
		s.pollWatch()
		if len(*events) != 0 {
			t.Errorf("pre-rename rescan block emitted events: %+v", *events)
		}
	})
}

func TestRenameFolderRegistersUnindexedExternalNote(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "work/proj/keep.md", "---\nid: k1\n---\n保留\n")
	s := startWith(t, root)
	listed(t, s)
	events := captureWatch(s)
	writeNote(t, root, "work/proj/new.md", "新笔记\n")
	derived := note.DerivedID("work/proj/new.md")

	res := s.RenameFolder(renameOf(s, "work/proj", "proj2"))
	if !res.OK {
		t.Fatalf("RenameFolder() = %+v", res)
	}
	var moved *MovedItem
	for i := range res.Data.(RenameFolderData).Moved {
		item := res.Data.(RenameFolderData).Moved[i]
		if item.From == "work/proj/new.md" {
			moved = &item
			break
		}
	}
	if moved == nil || moved.ID != derived || moved.To != "work/proj2/new.md" || moved.Note == nil {
		t.Fatalf("unindexed moved = %+v, want id %s at work/proj2/new.md", moved, derived)
	}
	saved := s.SaveBody(saveOf(s, *moved.Note, "保存后\n"))
	if !saved.OK {
		t.Fatalf("SaveBody(unindexed moved) = %+v", saved)
	}
	paths, _ := snapshotServiceIndex(s)
	if !slices.Contains(paths[derived], "work/proj2/new.md") {
		t.Errorf("index after rename = %v, want %s at work/proj2/new.md", paths, derived)
	}
	s.pollWatch()
	if len(*events) != 0 {
		t.Errorf("rename of unindexed note emitted events: %+v", *events)
	}
}

func TestRenameFolderTxnRollbackReturns2007AndKeepsFolder(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "work/r/req.md", "原始正文\n")
	s := startWith(t, root)
	listed(t, s)
	events := captureWatch(s)
	pathsBefore, seenBefore := snapshotServiceIndex(s)
	oldCommit := renameTxnCommit
	t.Cleanup(func() { renameTxnCommit = oldCommit })
	renameTxnCommit = func(tx *txn.Tx) ([]string, map[string]int64, error) {
		return nil, nil, fmt.Errorf("%w: injected", txn.ErrRolledBack)
	}
	res := s.RenameFolder(renameOf(s, "work/r", "r2"))
	if res.OK || res.Code != 2007 || res.Op != "RenameFolder" || res.Data != nil {
		t.Fatalf("RenameFolder(txn rollback) = %+v, want 2007", res)
	}
	if got := readFile(t, filepath.Join(root, "work", "r", "req.md")); got != "原始正文\n" {
		t.Errorf("folder content changed on txn rollback: %q", got)
	}
	if _, err := os.Stat(filepath.Join(root, "work", "r2")); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("folder renamed after txn rollback: %v", err)
	}
	assertServiceIndexUnchanged(t, s, pathsBefore, seenBefore)
	assertDirsEmpty(t, root, library.StagedDir, library.JournalDir)
	s.pollWatch()
	if len(*events) != 0 {
		t.Errorf("txn rollback emitted events: %+v", *events)
	}
}

func TestRenameFolderPinsBeforeRenameAndKeepsWatcherInSyncOnMoveFailure(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "work/r/req.md", "原始正文\n")
	s := startWith(t, root)
	listed(t, s)
	derived := note.DerivedID("work/r/req.md")
	events := captureWatch(s)

	oldMove := moveDir
	t.Cleanup(func() { moveDir = oldMove })
	moveDir = func(oldpath, newpath string) error {
		return errors.New("boom")
	}
	res := s.RenameFolder(renameOf(s, "work/r", "r2"))
	if res.OK || res.Code != 2002 || res.Op != "RenameFolder" {
		t.Fatalf("RenameFolder(dir failure) = %+v, want 2002", res)
	}
	if _, err := os.Stat(filepath.Join(root, "work", "r", "req.md")); err != nil {
		t.Errorf("folder moved despite failure: %v", err)
	}
	if got := readFile(t, filepath.Join(root, "work", "r", "req.md")); !strings.Contains(got, "id: "+derived) {
		t.Errorf("id was not pinned before directory rename:\n%s", got)
	}
	// 已固定 id 的写入要推进自写基线，下一轮轮询不能报成外部改动。
	s.pollWatch()
	if len(*events) != 0 {
		t.Errorf("id pin after failed rename emitted events: %+v", *events)
	}
	if got := listed(t, s); findNote(t, got, "work/r/req.md").ID != derived {
		t.Error("reloaded note id changed after failed rename")
	}

	// 事务提交失败不改目录名，保留外部改动。
	root2 := t.TempDir()
	writeNote(t, root2, "work/q/req.md", "原始正文\n")
	s2 := startWith(t, root2)
	listed(t, s2)
	oldSync := testSync
	t.Cleanup(func() { testSync = oldSync })
	fired := false
	testSync = func(step string) {
		if step != "RenameFolder:before-commit" || fired {
			return
		}
		fired = true
		writeNote(t, root2, "work/q/req.md", "被外部改了\n")
	}
	res2 := s2.RenameFolder(renameOf(s2, "work/q", "q2"))
	if !fired {
		t.Fatal("sync point RenameFolder:before-commit was not hit")
	}
	if res2.OK || res2.Code != 2004 {
		t.Fatalf("RenameFolder(txn failure) = %+v, want 2004", res2)
	}
	if _, err := os.Stat(filepath.Join(root2, "work", "q", "req.md")); err != nil {
		t.Errorf("folder renamed after txn failure: %v", err)
	}
	if got := readFile(t, filepath.Join(root2, "work", "q", "req.md")); !strings.Contains(got, "被外部改了") {
		t.Errorf("external content lost: %q", got)
	}
	assertDirsEmpty(t, root2, library.StagedDir, library.JournalDir)
}
