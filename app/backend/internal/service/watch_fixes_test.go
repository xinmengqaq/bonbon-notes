package service

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"tangzhi/internal/note"
)

func withReadHook(t *testing.T, fn func(path string, next func(string) ([]byte, error)) ([]byte, error)) {
	t.Helper()
	old := readFileHook
	t.Cleanup(func() { readFileHook = old })
	readFileHook = func(path string) ([]byte, error) {
		return fn(path, old)
	}
}

func TestListRegistersUnreadablePathAndRetriesWithoutRestart(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "notes/慢.md", "---\nid: slow\ncreated: 2026-12-01T09:00:00Z\nupdated: 2026-12-01T09:00:00Z\n---\n正文\n")
	s := startWith(t, root)
	events := captureWatch(s)
	failed := false
	withReadHook(t, func(path string, next func(string) ([]byte, error)) ([]byte, error) {
		if filepath.Base(path) == "慢.md" && !failed {
			failed = true
			return nil, errors.New("temporary read failure")
		}
		return next(path)
	})

	if notes := listed(t, s); len(notes) != 0 {
		t.Fatalf("List() with unreadable note = %v, want empty", notes)
	}
	// mtime + size 没有再变；登记重试后下一轮必须重新读到并进入索引。
	s.pollWatch()
	if len(*events) != 1 || (*events)[0].Kind != "added" || (*events)[0].Note == nil || (*events)[0].Note.Path != "notes/慢.md" {
		t.Fatalf("events = %+v, want one added for the retried note", *events)
	}
	if (*events)[0].Note.Body != "正文\n" {
		t.Errorf("body = %q, want the current disk content", (*events)[0].Note.Body)
	}
	s.pollWatch()
	if len(*events) != 1 {
		t.Fatalf("the recovered note was broadcast again: %+v", *events)
	}
	if res := s.SaveBody(saveOf(s, *(*events)[0].Note, "\n存回去\n")); !res.OK {
		t.Errorf("SaveBody() after retry = %+v, want ok", res)
	}
}

// List 读失败登记重试后，下一轮 Stat 也失败不能清掉重试；同戳恢复后只同步一次，不重报。
func TestListRetrySurvivesStatFailureAndRecoversOnce(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "notes/慢.md", "---\nid: slow\ncreated: 2026-12-01T09:00:00Z\nupdated: 2026-12-01T09:00:00Z\n---\n正文\n")
	s := startWith(t, root)
	events := captureWatch(s)
	failed := false
	withReadHook(t, func(path string, next func(string) ([]byte, error)) ([]byte, error) {
		if filepath.Base(path) == "慢.md" && !failed {
			failed = true
			return nil, errors.New("temporary read failure")
		}
		return next(path)
	})

	if notes := listed(t, s); len(notes) != 0 {
		t.Fatalf("List() with unreadable note = %v, want empty", notes)
	}
	unlock := lockFileExclusive(t, filepath.Join(root, "notes", "慢.md"))
	s.pollWatch()
	if len(*events) != 0 {
		t.Fatalf("Stat failure emitted events: %+v", *events)
	}
	unlock()
	s.pollWatch()
	if len(*events) != 1 || (*events)[0].Kind != "added" || (*events)[0].Note == nil || (*events)[0].Note.Path != "notes/慢.md" {
		t.Fatalf("events after Stat recovered = %+v, want one added for the same-stamp note", *events)
	}
	s.pollWatch()
	if len(*events) != 1 {
		t.Fatalf("recovered retry broadcast again: %+v", *events)
	}
	if res := s.SaveBody(saveOf(s, *(*events)[0].Note, "\n存回去\n")); !res.OK {
		t.Errorf("SaveBody() after recovered retry = %+v", res)
	}
}

func TestRepeatedListKeepsLastValidContentForUnreadablePath(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "notes/甲.md", "---\nid: a\n---\n甲的旧正文\n")
	writeNote(t, root, "notes/乙.md", "---\nid: b\n---\n乙正文\n")
	s := startWith(t, root)
	first := listed(t, s)
	if len(first) != 2 {
		t.Fatalf("first List() = %v", first)
	}
	oldA := findNote(t, first, "notes/甲.md")
	events := captureWatch(s)
	fail := false
	withReadHook(t, func(path string, next func(string) ([]byte, error)) ([]byte, error) {
		if filepath.Base(path) == "甲.md" && fail {
			return nil, errors.New("temporary read failure")
		}
		return next(path)
	})
	fail = true
	second := listed(t, s)
	gotA, ok := findNoteOK(second, "notes/甲.md")
	if !ok || gotA.Body != oldA.Body || gotA.MTime != oldA.MTime {
		t.Errorf("repeated List dropped/changed the last valid note: %+v", second)
	}
	// 期间磁盘又改了；恢复读取后以当前磁盘为准，不重放旧内容。
	writeNote(t, root, "notes/甲.md", "---\nid: a\n---\n甲改长了的外部正文\n")
	fail = false
	s.pollWatch()
	if len(*events) != 1 || (*events)[0].Kind != "updated" || (*events)[0].Note == nil || !strings.Contains((*events)[0].Note.Body, "改长了") {
		t.Fatalf("events = %+v, want one updated with the latest disk content", *events)
	}
	s.pollWatch()
	if len(*events) != 1 {
		t.Fatalf("updated retry was broadcast again: %+v", *events)
	}
}

func findNoteOK(notes []note.Note, rel string) (note.Note, bool) {
	for _, n := range notes {
		if n.Path == rel {
			return n, true
		}
	}
	return note.Note{}, false
}

func TestExternalReadFailureRetriesOnlyTheFailedPath(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "notes/甲.md", "---\nid: a\n---\n甲旧\n")
	s := startWith(t, root)
	listed(t, s)
	events := captureWatch(s)
	writeNote(t, root, "notes/甲.md", "---\nid: a\n---\n甲外部新正文\n")
	writeNote(t, root, "notes/乙.md", "---\nid: b\n---\n乙外部新增\n")
	failedB := false
	withReadHook(t, func(path string, next func(string) ([]byte, error)) ([]byte, error) {
		if filepath.Base(path) == "乙.md" && !failedB {
			failedB = true
			return nil, errors.New("temporary read failure")
		}
		return next(path)
	})

	s.pollWatch()
	if len(*events) != 1 || (*events)[0].Kind != "updated" || (*events)[0].Note == nil || (*events)[0].Note.ID != "a" {
		t.Fatalf("first poll events = %+v, want only the readable note synced", *events)
	}
	// 下一轮只重报失败的那篇；已经成功的甲不能重复广播。
	s.pollWatch()
	if len(*events) != 2 || (*events)[1].Kind != "added" || (*events)[1].Note == nil || (*events)[1].Note.ID != "b" {
		t.Fatalf("second poll events = %+v, want only 乙 added", *events)
	}
	s.pollWatch()
	if len(*events) != 2 {
		t.Fatalf("events repeated after both paths were confirmed: %+v", *events)
	}
}

func TestReadRetryUsesLatestDiskContentAfterAnotherModify(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "notes/甲.md", "---\nid: a\n---\n旧\n")
	s := startWith(t, root)
	listed(t, s)
	events := captureWatch(s)
	writeNote(t, root, "notes/甲.md", "---\nid: a\n---\n第一版外部内容\n")
	failed := false
	withReadHook(t, func(path string, next func(string) ([]byte, error)) ([]byte, error) {
		if !failed {
			failed = true
			return nil, errors.New("temporary read failure")
		}
		return next(path)
	})
	s.pollWatch()
	if len(*events) != 0 {
		t.Fatalf("read failure must not broadcast: %+v", *events)
	}
	writeNote(t, root, "notes/甲.md", "---\nid: a\n---\n第二版最新的外部内容更长\n")
	s.pollWatch()
	if len(*events) != 1 || (*events)[0].Note == nil || !strings.Contains((*events)[0].Note.Body, "第二版最新") {
		t.Fatalf("events = %+v, want the latest version only", *events)
	}
}

func TestRenameTargetReadFailureDoesNotRemoveSource(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "notes/甲.md", "---\nid: a\n---\n甲正文\n")
	s := startWith(t, root)
	listed(t, s)
	events := captureWatch(s)
	if err := os.Rename(filepath.Join(root, "notes", "甲.md"), filepath.Join(root, "notes", "乙.md")); err != nil {
		t.Fatal(err)
	}
	failTarget := true
	withReadHook(t, func(path string, next func(string) ([]byte, error)) ([]byte, error) {
		if filepath.Base(path) == "乙.md" && failTarget {
			return nil, errors.New("temporary read failure")
		}
		return next(path)
	})
	s.pollWatch()
	if len(*events) != 0 {
		t.Fatalf("rename target read failure emitted events: %+v", *events)
	}
	paths := pathsSnapshot(s)
	if !slices.Equal(paths["a"], []string{"notes/甲.md"}) {
		t.Errorf("source path was removed before target became readable: %v", paths)
	}
	failTarget = false
	s.pollWatch()
	if len(*events) != 1 || (*events)[0].Kind != "updated" || (*events)[0].Note == nil || (*events)[0].Note.Path != "notes/乙.md" {
		t.Fatalf("events = %+v, want one updated after rename target becomes readable", *events)
	}
	if paths := pathsSnapshot(s); !slices.Equal(paths["a"], []string{"notes/乙.md"}) {
		t.Errorf("index after rename = %v, want notes/乙.md only", paths)
	}
	if res := s.SaveBody(saveOf(s, *(*events)[0].Note, "\n改名后存\n")); !res.OK {
		t.Errorf("SaveBody() after retried rename = %+v", res)
	}
	s.pollWatch()
	if len(*events) != 1 {
		t.Fatalf("rename retry broadcast again: %+v", *events)
	}
}

func TestDeletedRetryPathBecomesRemoved(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "notes/甲.md", "---\nid: a\n---\n甲正文\n")
	s := startWith(t, root)
	listed(t, s)
	events := captureWatch(s)
	writeNote(t, root, "notes/甲.md", "---\nid: a\n---\n改了一下\n")
	failed := false
	withReadHook(t, func(path string, next func(string) ([]byte, error)) ([]byte, error) {
		if !failed {
			failed = true
			return nil, errors.New("temporary read failure")
		}
		return next(path)
	})
	s.pollWatch()
	if len(*events) != 0 {
		t.Fatalf("failed read produced events: %+v", *events)
	}
	if err := os.Remove(filepath.Join(root, "notes", "甲.md")); err != nil {
		t.Fatal(err)
	}
	s.pollWatch()
	if len(*events) != 1 || (*events)[0].Kind != "removed" || (*events)[0].ID != "a" {
		t.Fatalf("events = %+v, want one removed", *events)
	}
	if paths := pathsSnapshot(s); len(paths) != 0 {
		t.Errorf("index still has deleted note: %v", paths)
	}
	if res := s.SaveBody(SaveInput{ID: "a", Path: "notes/甲.md", Body: "x", BaseMTime: 1, Gen: genOf(s)}); res.OK || res.Code != 1001 {
		t.Errorf("SaveBody() after retry delete = %+v, want 1001", res)
	}
}

func TestOldRootRetryDoesNotLeakIntoTheNewRoot(t *testing.T) {
	rootA, rootB := t.TempDir(), t.TempDir()
	writeNote(t, rootA, "notes/同路径.md", "---\nid: oldid\n---\n旧库\n")
	writeNote(t, rootB, "notes/同路径.md", "---\nid: newid\n---\n新库\n")
	s := startWith(t, rootA)
	events := captureWatch(s)
	fail := true
	withReadHook(t, func(path string, next func(string) ([]byte, error)) ([]byte, error) {
		if filepath.Dir(path) == filepath.Join(rootA, "notes") && fail {
			return nil, errors.New("old root unreadable")
		}
		return next(path)
	})
	listed(t, s) // old root note unreadable -> registered retry
	fail = false
	s.setRoot(rootB)
	s.pollWatch()
	if len(*events) != 0 {
		t.Fatalf("old-root retry leaked after switching roots: %+v", *events)
	}
	writeNote(t, rootA, "notes/同路径.md", "---\nid: oldid\n---\n旧库又改了\n")
	s.pollWatch()
	if len(*events) != 0 {
		t.Fatalf("old root change leaked after switching roots: %+v", *events)
	}
}

func TestExternalIdentityChangeAtSamePathInvalidatesOldID(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "notes/a.md", "---\nid: A\n---\n旧身份\n")
	s := startWith(t, root)
	old := findNote(t, listed(t, s), "notes/a.md")
	events := captureWatch(s)
	writeNote(t, root, "notes/a.md", "---\nid: B\n---\n新身份\n")

	s.pollWatch()
	if len(*events) != 2 {
		t.Fatalf("events = %+v, want removed A and added B", *events)
	}
	if (*events)[0].Kind != "removed" || (*events)[0].ID != "A" || (*events)[0].Path != "notes/a.md" {
		t.Errorf("first event = %+v, want removed A", (*events)[0])
	}
	if (*events)[1].Kind != "added" || (*events)[1].Note == nil || (*events)[1].Note.ID != "B" {
		t.Errorf("second event = %+v, want added B", (*events)[1])
	}
	paths, seen := snapshotServiceIndex(s)
	if len(paths["A"]) != 0 || !slices.Equal(paths["B"], []string{"notes/a.md"}) {
		t.Errorf("paths = %v, want A invalidated and B at a.md", paths)
	}
	if len(seen) != 1 || seen["notes/a.md"].ID != "B" {
		t.Errorf("seen = %v, want only B at a.md", seen)
	}
	if res := s.SaveBody(SaveInput{ID: "A", Path: old.Path, Body: "\n旧请求不该写\n", BaseMTime: old.MTime, Gen: genOf(s)}); res.OK || res.Code != 1001 {
		t.Errorf("SaveBody(old id) = %+v, want 1001", res)
	}
	if got := readFile(t, filepath.Join(root, "notes", "a.md")); !strings.Contains(got, "新身份") {
		t.Errorf("external B file was changed: %q", got)
	}
	bNote := (*events)[1].Note
	if bNote.Path != "notes/a.md" || (*events)[1].Path != "notes/a.md" || (*events)[1].Gen != genOf(s) {
		t.Errorf("added event = %+v, want path and gen", (*events)[1])
	}
	saveRes := s.SaveBody(saveOf(s, *bNote, "\nB 保存\n"))
	if !saveRes.OK {
		t.Fatalf("SaveBody(B) = %+v, want ok", saveRes)
	}
	tags := []string{"更新后"}
	bCurrent := saveRes.Data.(note.Note)
	updated := mustUpdateMeta(t, s, MetaInput{ID: "B", Path: bCurrent.Path, BaseMTime: bCurrent.MTime, Gen: genOf(s), Tags: &tags})
	if updated.ID != "B" || updated.Path != "notes/a.md" || !slices.Equal(updated.Tags, tags) {
		t.Fatalf("UpdateMeta(B) = %+v, want tags updated at a.md", updated)
	}
	paths, seen = snapshotServiceIndex(s)
	if !slices.Equal(paths["B"], []string{"notes/a.md"}) || !slices.Equal(seen["notes/a.md"].Tags, tags) {
		t.Errorf("after UpdateMeta: paths=%v seen=%v", paths, seen)
	}
	stubTrash(t, moveTrash(t))
	if res := s.Delete(refOf(s, updated)); !res.OK {
		t.Fatalf("Delete(B) = %+v, want ok", res)
	}
	paths, seen = snapshotServiceIndex(s)
	if len(paths) != 0 || len(seen) != 0 {
		t.Errorf("after Delete(B): paths=%v seen=%v, want empty", paths, seen)
	}
	if _, err := os.Stat(filepath.Join(root, "notes", "a.md")); !errors.Is(err, fs.ErrNotExist) {
		t.Errorf("deleted note still on disk: %v", err)
	}
}

func TestExternalSwapIDsKeepsBothNotesResolvable(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "notes/a.md", "---\nid: A\n---\nA 的正文\n")
	writeNote(t, root, "notes/b.md", "---\nid: B\n---\nB 的正文\n")
	s := startWith(t, root)
	listed(t, s)
	events := captureWatch(s)
	writeNote(t, root, "notes/a.md", "---\nid: B\n---\nB 现在在 a\n")
	writeNote(t, root, "notes/b.md", "---\nid: A\n---\nA 现在在 b\n")

	s.pollWatch()
	if len(*events) != 2 {
		t.Fatalf("events = %+v, want two updated events", *events)
	}
	for _, ev := range *events {
		if ev.Kind != "updated" || ev.Note == nil || ev.Path != ev.Note.Path || ev.PreviousPath != "" || ev.Gen != genOf(s) {
			t.Errorf("event = %+v, want updated at its final path without previousPath", ev)
		}
	}
	paths, seen := snapshotServiceIndex(s)
	if !slices.Equal(paths["A"], []string{"notes/b.md"}) || !slices.Equal(paths["B"], []string{"notes/a.md"}) {
		t.Fatalf("paths = %v, want A→b.md and B→a.md", paths)
	}
	if len(seen) != 2 || seen["notes/a.md"].ID != "B" || seen["notes/b.md"].ID != "A" {
		t.Fatalf("seen = %v, want a.md=B and b.md=A", seen)
	}
	byID := map[string]*note.Note{}
	for _, ev := range *events {
		byID[ev.Note.ID] = ev.Note
	}
	saved := map[string]note.Note{}
	for _, id := range []string{"A", "B"} {
		n := byID[id]
		if n == nil {
			t.Fatalf("missing updated event for %s", id)
		}
		res := s.SaveBody(saveOf(s, *n, "\n"+id+" 保存\n"))
		if !res.OK {
			t.Errorf("SaveBody(%s) = %+v, want ok", id, res)
			continue
		}
		saved[id] = res.Data.(note.Note)
	}
	// 旧路径不再属于原 id：拿旧证据保存必须拒绝。
	oldTarget := SaveInput{ID: "A", Path: "notes/a.md", Body: "x", BaseMTime: saved["B"].MTime, Gen: genOf(s)}
	if res := s.SaveBody(oldTarget); res.OK || res.Code != 1001 {
		t.Errorf("SaveBody(old swapped target) = %+v, want 1001", res)
	}
	tags := []string{"交换后"}
	aNow := saved["A"]
	updated := mustUpdateMeta(t, s, MetaInput{ID: "A", Path: aNow.Path, BaseMTime: aNow.MTime, Gen: genOf(s), Tags: &tags})
	if updated.Path != "notes/b.md" || !slices.Equal(updated.Tags, tags) {
		t.Fatalf("UpdateMeta(A) = %+v, want tags on b.md", updated)
	}
	paths, seen = snapshotServiceIndex(s)
	if !slices.Equal(paths["A"], []string{"notes/b.md"}) || !slices.Equal(seen["notes/b.md"].Tags, tags) {
		t.Errorf("after UpdateMeta(A): paths=%v seen=%v", paths, seen)
	}
}

func TestDuplicateSharedIDThenOneChangesToNewID(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "notes/a.md", "---\nid: A\n---\nA 第一份\n")
	writeNote(t, root, "notes/b.md", "---\nid: A\n---\nA 第二份\n")
	s := startWith(t, root)
	list := listed(t, s)
	a := findNote(t, list, "notes/a.md")
	bBefore := readFile(t, filepath.Join(root, "notes/b.md"))
	if res := s.SaveBody(SaveInput{ID: "A", Path: "missing.md", Body: "x", BaseMTime: a.MTime, Gen: genOf(s)}); res.OK || res.Code != 1001 {
		t.Fatalf("SaveBody(A) with a path not in the index = %+v, want 1001", res)
	}
	if res := s.SaveBody(saveOf(s, a, "x")); !res.OK {
		t.Fatalf("SaveBody(A) with its explicit path = %+v, want ok", res)
	}
	if readFile(t, filepath.Join(root, "notes/b.md")) != bBefore {
		t.Error("SaveBody(A) changed the other duplicate file")
	}
	events := captureWatch(s)
	writeNote(t, root, "notes/b.md", "---\nid: B\n---\nB 独立了\n")
	s.pollWatch()
	paths, seen := snapshotServiceIndex(s)
	if !slices.Equal(paths["A"], []string{"notes/a.md"}) || !slices.Equal(paths["B"], []string{"notes/b.md"}) {
		t.Fatalf("paths after resolving duplicate = %v", paths)
	}
	if len(seen) != 2 || seen["notes/a.md"].ID != "A" || seen["notes/b.md"].ID != "B" {
		t.Fatalf("seen after resolving duplicate = %v", seen)
	}
	if len(*events) != 2 {
		t.Fatalf("events = %+v, want removed A and added B at b.md", *events)
	}
	if (*events)[0].Kind != "removed" || (*events)[0].ID != "A" || (*events)[0].Path != "notes/b.md" {
		t.Errorf("first event = %+v, want removed A at b.md", (*events)[0])
	}
	var bEvent *note.Note
	for _, ev := range *events {
		if ev.Kind == "added" && ev.Note != nil && ev.Note.ID == "B" && ev.Path == "notes/b.md" {
			bEvent = ev.Note
		}
	}
	if bEvent == nil {
		t.Fatalf("events = %+v, want B added at b.md", *events)
	}
	aNow := findNote(t, listed(t, s), "notes/a.md")
	resA := s.SaveBody(saveOf(s, aNow, "\nA 可写了\n"))
	if !resA.OK {
		t.Errorf("SaveBody(A) after resolving duplicate = %+v", resA)
	}
	resB := s.SaveBody(saveOf(s, *bEvent, "\nB 可写了\n"))
	if !resB.OK {
		t.Errorf("SaveBody(B) = %+v", resB)
	}
	bCurrent := resB.Data.(note.Note)
	tags := []string{"独立"}
	got := mustUpdateMeta(t, s, MetaInput{ID: "B", Path: bCurrent.Path, BaseMTime: bCurrent.MTime, Gen: genOf(s), Tags: &tags})
	if got.Path != "notes/b.md" || !slices.Equal(got.Tags, tags) {
		t.Errorf("UpdateMeta(B) = %+v", got)
	}
	paths, seen = snapshotServiceIndex(s)
	if !slices.Equal(paths["B"], []string{"notes/b.md"}) || !slices.Equal(seen["notes/b.md"].Tags, tags) {
		t.Errorf("after UpdateMeta(B): paths=%v seen=%v", paths, seen)
	}
	stubTrash(t, moveTrash(t))
	if res := s.Delete(refOf(s, got)); !res.OK {
		t.Fatalf("Delete(B) = %+v, want ok", res)
	}
	paths, seen = snapshotServiceIndex(s)
	if len(paths) != 1 || !slices.Equal(paths["A"], []string{"notes/a.md"}) || len(seen) != 1 || seen["notes/a.md"].ID != "A" {
		t.Errorf("after Delete(B): paths=%v seen=%v, want A only", paths, seen)
	}
}

func TestIdentityChangeThenDeleteLeavesNoResidue(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "notes/a.md", "---\nid: A\n---\n旧\n")
	s := startWith(t, root)
	listed(t, s)
	events := captureWatch(s)
	writeNote(t, root, "notes/a.md", "---\nid: B\n---\n换身份\n")
	s.pollWatch()
	if len(*events) != 2 {
		t.Fatalf("identity change events = %+v", *events)
	}
	if err := os.Remove(filepath.Join(root, "notes", "a.md")); err != nil {
		t.Fatal(err)
	}
	s.pollWatch()
	if len(*events) != 3 || (*events)[2].Kind != "removed" || (*events)[2].ID != "B" {
		t.Fatalf("delete events = %+v, want removed B", *events)
	}
	paths, seen := snapshotServiceIndex(s)
	if len(paths) != 0 || len(seen) != 0 {
		t.Errorf("after delete: paths=%v seen=%v, want empty", paths, seen)
	}
	for _, id := range []string{"A", "B"} {
		if res := s.SaveBody(SaveInput{ID: id, Path: "notes/a.md", Body: "x", BaseMTime: 1, Gen: genOf(s)}); res.OK || res.Code != 1001 {
			t.Errorf("SaveBody(%s) after delete = %+v, want 1001", id, res)
		}
	}
}

// 已有 id=A 的旧路径仍在时，外部新增的同 ID 副本必须按新路径分别 added，不能合并成 updated。
func TestDuplicateIDExternalCopyIsAddedPerPath(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "notes/a.md", "---\nid: A\n---\n原篇\n")
	s := startWith(t, root)
	listed(t, s)
	events := captureWatch(s)
	writeNote(t, root, "notes/b.md", "---\nid: A\n---\n副本\n")

	s.pollWatch()
	if len(*events) != 1 {
		t.Fatalf("events = %+v, want one added for the copy", *events)
	}
	ev := (*events)[0]
	if ev.Kind != "added" || ev.Note == nil || ev.Note.ID != "A" || ev.Note.Path != "notes/b.md" {
		t.Fatalf("event = %+v, want added A at notes/b.md", ev)
	}
	paths, seen := snapshotServiceIndex(s)
	if !slices.Equal(paths["A"], []string{"notes/a.md", "notes/b.md"}) {
		t.Errorf("paths = %v, want both paths for A", paths)
	}
	if len(seen) != 2 || seen["notes/a.md"].ID != "A" || seen["notes/b.md"].ID != "A" {
		t.Errorf("seen = %v, want both paths under A", seen)
	}
	a := findNote(t, listed(t, s), "notes/a.md")
	if res := s.SaveBody(saveOf(s, a, "x")); !res.OK {
		t.Errorf("SaveBody(A) with its explicit path = %+v, want ok", res)
	}
	if res := s.SaveBody(SaveInput{ID: "A", Path: "missing.md", Body: "x", BaseMTime: a.MTime, Gen: genOf(s)}); res.OK || res.Code != 1001 {
		t.Errorf("SaveBody(A) with a path not indexed = %+v, want 1001", res)
	}
	s.pollWatch()
	if len(*events) != 1 {
		t.Fatalf("copy reported again: %+v", *events)
	}
}

func TestDuplicateIDPartialRemovalKeepsUpdatesAndAddsCopies(t *testing.T) {
	for _, tc := range []struct {
		name    string
		changed []string
	}{
		{"unchanged", nil},
		{"one changed", []string{"notes/b.md"}},
		{"both changed", []string{"notes/b.md", "notes/c.md"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root := t.TempDir()
			const header = "---\nid: A\n---\n"
			for _, p := range []string{"notes/a.md", "notes/b.md", "notes/c.md"} {
				writeNote(t, root, p, header+"原文\n")
			}
			s := startWith(t, root)
			listed(t, s)
			events := captureWatch(s)

			if err := os.Remove(filepath.Join(root, "notes", "a.md")); err != nil {
				t.Fatal(err)
			}
			for _, p := range tc.changed {
				writeNote(t, root, p, header+"外部更新 "+p+"\n")
			}
			writeNote(t, root, "notes/d.md", header+"新副本\n")
			s.pollWatch()

			want := map[string]string{"notes/a.md": "removed", "notes/d.md": "added"}
			for _, p := range tc.changed {
				want[p] = "updated"
			}
			paths, seen := snapshotServiceIndex(s)
			if len(paths) != 1 || !slices.Equal(paths["A"], []string{"notes/b.md", "notes/c.md", "notes/d.md"}) || len(seen) != 3 {
				t.Fatalf("paths=%v seen=%v, want b, c and d", paths, seen)
			}
			if _, ok := seen["notes/a.md"]; ok {
				t.Errorf("old path still indexed: %v", seen)
			}
			if len(*events) != len(want) {
				t.Fatalf("events = %+v, want %v", *events, want)
			}
			for _, ev := range *events {
				kind, ok := want[ev.Path]
				if !ok || ev.Kind != kind || ev.Gen != genOf(s) {
					t.Fatalf("unexpected event = %+v, want %v", ev, want)
				}
				if kind == "removed" {
					if ev.ID != "A" || ev.Note != nil || ev.PreviousPath != "" {
						t.Fatalf("removed event = %+v, want only id and path without note or previousPath", ev)
					}
				} else if ev.Note == nil || ev.Note.ID != "A" || ev.Note.Path != ev.Path || ev.PreviousPath != "" || ev.Note.Body != seen[ev.Path].Body {
					t.Fatalf("event = %+v, want %s at its own path without previousPath", ev, kind)
				}
				delete(want, ev.Path)
			}
			if len(want) != 0 {
				t.Fatalf("missing events: %v", want)
			}
			*events = nil
			s.pollWatch()
			if len(*events) != 0 {
				t.Fatalf("events repeated: %+v", *events)
			}
		})
	}
}

// 同一 id 多副本里删一条旧路径并新建一条同正文路径，不能按一对一改名猜测。
func TestDuplicateIDPartialRemovalWithSameBodyNewCopyIsRemovedAndAdded(t *testing.T) {
	root := t.TempDir()
	const content = "---\nid: A\n---\n同一正文\n"
	for _, p := range []string{"notes/a.md", "notes/b.md", "notes/c.md"} {
		writeNote(t, root, p, content)
	}
	s := startWith(t, root)
	listed(t, s)
	events := captureWatch(s)

	if err := os.Remove(filepath.Join(root, "notes", "a.md")); err != nil {
		t.Fatal(err)
	}
	writeNote(t, root, "notes/d.md", content)
	s.pollWatch()

	if len(*events) != 2 {
		t.Fatalf("events = %+v, want removed a and added d", *events)
	}
	removed, added := (*events)[0], (*events)[1]
	if removed.Kind != "removed" || removed.ID != "A" || removed.Path != "notes/a.md" || removed.Note != nil {
		t.Fatalf("first event = %+v, want removed notes/a.md", removed)
	}
	if added.Kind != "added" || added.Note == nil || added.Note.ID != "A" || added.Path != "notes/d.md" ||
		added.Note.Path != "notes/d.md" || added.PreviousPath != "" || added.Note.Body != "同一正文\n" {
		t.Fatalf("second event = %+v, want added notes/d.md without previousPath", added)
	}
	paths, seen := snapshotServiceIndex(s)
	if !slices.Equal(paths["A"], []string{"notes/b.md", "notes/c.md", "notes/d.md"}) || len(seen) != 3 {
		t.Errorf("paths=%v seen=%v, want only b, c, d for A", paths, seen)
	}
}

// 同一轮出现同一 id 的多个新路径：每个副本都要有各自的 added。
func TestDuplicateIDMultipleNewPathsInSameRoundAreAddedSeparately(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "notes/a.md", "---\nid: A\n---\n原篇\n")
	s := startWith(t, root)
	listed(t, s)
	events := captureWatch(s)
	writeNote(t, root, "notes/b.md", "---\nid: A\n---\n副本一\n")
	writeNote(t, root, "notes/c.md", "---\nid: A\n---\n副本二\n")

	s.pollWatch()
	if len(*events) != 2 {
		t.Fatalf("events = %+v, want two added copies", *events)
	}
	got := map[string]bool{}
	for _, ev := range *events {
		if ev.Kind != "added" || ev.Note == nil || ev.Note.ID != "A" {
			t.Fatalf("event = %+v, want added A", ev)
		}
		got[ev.Note.Path] = true
	}
	if !got["notes/b.md"] || !got["notes/c.md"] {
		t.Errorf("added paths = %v, want b.md and c.md separately", got)
	}
	paths, seen := snapshotServiceIndex(s)
	if !slices.Equal(paths["A"], []string{"notes/a.md", "notes/b.md", "notes/c.md"}) {
		t.Errorf("paths = %v, want all three paths", paths)
	}
	if len(seen) != 3 {
		t.Errorf("seen = %v, want three records", seen)
	}
}

// 新出现的重复 id 在同一轮落成多个路径时，也不能按 id 合并成一条 added。
func TestNewDuplicateIDMultiplePathsInSameRoundEmitOneAddedEach(t *testing.T) {
	root := t.TempDir()
	s := startWith(t, root)
	listed(t, s)
	events := captureWatch(s)
	writeNote(t, root, "notes/甲.md", "---\nid: X\n---\n第一份\n")
	writeNote(t, root, "notes/乙.md", "---\nid: X\n---\n第二份\n")

	s.pollWatch()
	if len(*events) != 2 {
		t.Fatalf("events = %+v, want two added events", *events)
	}
	for _, ev := range *events {
		if ev.Kind != "added" || ev.Note == nil || ev.Note.ID != "X" {
			t.Fatalf("event = %+v, want added X", ev)
		}
	}
	paths, seen := snapshotServiceIndex(s)
	gotPaths := slices.Clone(paths["X"])
	slices.Sort(gotPaths)
	if !slices.Equal(gotPaths, []string{"notes/乙.md", "notes/甲.md"}) {
		t.Errorf("paths = %v, want both new paths", paths)
	}
	if len(seen) != 2 {
		t.Errorf("seen = %v, want two records", seen)
	}
}

func TestSameIDRenameWithNewCopyReportsBothPaths(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "notes/a.md", "---\nid: A\n---\n原文\n")
	s := startWith(t, root)
	listed(t, s)
	events := captureWatch(s)
	if err := os.Rename(filepath.Join(root, "notes", "a.md"), filepath.Join(root, "notes", "b.md")); err != nil {
		t.Fatal(err)
	}
	writeNote(t, root, "notes/c.md", "---\nid: A\n---\n额外副本\n")
	s.pollWatch()
	if len(*events) != 3 {
		t.Fatalf("events = %+v, want removed and two added", *events)
	}
	ev := (*events)[0]
	if ev.Kind != "removed" || ev.ID != "A" || ev.Path != "notes/a.md" {
		t.Fatalf("first event = %+v, want removed notes/a.md", ev)
	}
	for i, want := range []string{"notes/b.md", "notes/c.md"} {
		e := (*events)[i+1]
		if e.Kind != "added" || e.Note == nil || e.Note.ID != "A" || e.Note.Path != want || e.PreviousPath != "" {
			t.Fatalf("event %d = %+v, want added %s", i+1, e, want)
		}
	}
	paths, seen := snapshotServiceIndex(s)
	if !slices.Equal(paths["A"], []string{"notes/b.md", "notes/c.md"}) || len(seen) != 2 {
		t.Errorf("paths=%v seen=%v, want only b.md and c.md", paths, seen)
	}
}

// 同 ID 改名但本轮删除因另一个 upsert 读失败被推迟时，仍是 updated，不能误报成新增副本。
func TestSameIDRenameWithDeferredRemovalIsUpdatedNotAdded(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "notes/a.md", "---\nid: A\n---\n旧正文\n")
	s := startWith(t, root)
	listed(t, s)
	events := captureWatch(s)
	if err := os.Rename(filepath.Join(root, "notes", "a.md"), filepath.Join(root, "notes", "b.md")); err != nil {
		t.Fatal(err)
	}
	writeNote(t, root, "notes/c.md", "---\nid: C\n---\n暂时读不了\n")
	failC := true
	withReadHook(t, func(path string, next func(string) ([]byte, error)) ([]byte, error) {
		if filepath.Base(path) == "c.md" && failC {
			return nil, errors.New("temporary read failure")
		}
		return next(path)
	})
	s.pollWatch()
	if len(*events) != 1 || (*events)[0].Kind != "updated" || (*events)[0].Note == nil || (*events)[0].Note.Path != "notes/b.md" || (*events)[0].PreviousPath != "notes/a.md" {
		t.Fatalf("events = %+v, want one updated rename for the renamed note, not an added copy", *events)
	}
	failC = false
	s.pollWatch()
	if len(*events) != 3 || (*events)[1].Kind != "removed" || (*events)[1].ID != "A" || (*events)[1].Path != "notes/a.md" ||
		(*events)[2].Kind != "added" || (*events)[2].Note == nil || (*events)[2].Note.ID != "C" {
		t.Fatalf("events after c was readable = %+v, want deferred source removed then C added", *events)
	}
	paths, seen := snapshotServiceIndex(s)
	if !slices.Equal(paths["A"], []string{"notes/b.md"}) || !slices.Equal(paths["C"], []string{"notes/c.md"}) {
		t.Errorf("paths = %v, want A only at b.md and C at c.md", paths)
	}
	if _, ok := seen["notes/a.md"]; ok {
		t.Errorf("seen still has the old path: %v", seen)
	}
}

// 扫描不完整等原因导致源路径的删除没有上报时，新路径同 ID 也不能被误判为新增副本。
func TestSameIDRenameWithoutReportedRemovalIsUpdatedNotAdded(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "notes/a.md", "---\nid: A\n---\n旧正文\n")
	s := startWith(t, root)
	listed(t, s)
	events := captureWatch(s)
	// 模拟扫描不完整：基线里已经没有旧路径的删除报告。
	s.watcher.RecordRemove("notes/a.md")
	if err := os.Rename(filepath.Join(root, "notes", "a.md"), filepath.Join(root, "notes", "b.md")); err != nil {
		t.Fatal(err)
	}
	s.pollWatch()
	if len(*events) != 1 || (*events)[0].Kind != "updated" || (*events)[0].Note == nil || (*events)[0].Note.Path != "notes/b.md" || (*events)[0].PreviousPath != "notes/a.md" {
		t.Fatalf("events = %+v, want one updated rename, not added", *events)
	}
	paths, seen := snapshotServiceIndex(s)
	if !slices.Equal(paths["A"], []string{"notes/b.md"}) || len(seen) != 1 {
		t.Errorf("paths=%v seen=%v, want only the new path", paths, seen)
	}
}

func TestDotDirectoriesAreScannedListedAndWatched(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, ".日记/今天.md", "---\nid: diary\n---\n点目录日记\n")
	writeNote(t, root, ".obsidian/meta.md", "---\nid: meta\n---\n点目录配置\n")
	writeNote(t, root, "covers/忽略.md", "ignored\n")
	writeNote(t, root, "media/忽略.md", "ignored\n")
	writeNote(t, root, ".journal/忽略.md", "ignored\n")
	writeNote(t, root, ".staged/忽略.md", "ignored\n")
	writeNote(t, root, ".bonbon-notes/忽略.md", "ignored\n")
	s := startWith(t, root)
	notes := listed(t, s)
	if len(notes) != 2 {
		t.Fatalf("List() = %v, want the two dot-directory notes", notes)
	}
	events := captureWatch(s)
	writeNote(t, root, ".日记/新篇.md", "---\nid: newdiary\n---\n新增\n")
	writeNote(t, root, "covers/外部忽略.md", "ignored\n")
	writeNote(t, root, ".bonbon-notes/外部忽略.md", "ignored\n")
	s.pollWatch()
	if len(*events) != 1 || (*events)[0].Kind != "added" || (*events)[0].Note == nil || (*events)[0].Note.Path != ".日记/新篇.md" {
		t.Fatalf("add events = %+v, want only the dot-directory note", *events)
	}
	writeNote(t, root, ".日记/新篇.md", "---\nid: newdiary\n---\n改了更长\n")
	s.pollWatch()
	if len(*events) != 2 || (*events)[1].Kind != "updated" || (*events)[1].Note == nil || (*events)[1].Note.Path != ".日记/新篇.md" {
		t.Fatalf("modify events = %+v", *events)
	}
	if err := os.Remove(filepath.Join(root, ".日记", "新篇.md")); err != nil {
		t.Fatal(err)
	}
	s.pollWatch()
	if len(*events) != 3 || (*events)[2].Kind != "removed" || (*events)[2].Path != ".日记/新篇.md" {
		t.Fatalf("delete events = %+v", *events)
	}
}
