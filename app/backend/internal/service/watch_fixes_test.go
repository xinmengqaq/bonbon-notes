package service

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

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
	if len(*events) != 1 || (*events)[0].Kind != "updated" || (*events)[0].Note == nil || (*events)[0].Note.Path != "notes/甲.md" {
		t.Fatalf("first poll events = %+v, want only the readable note synced", *events)
	}
	// 下一轮只重报失败的那篇；已经成功的甲不能重复广播。
	s.pollWatch()
	if len(*events) != 2 || (*events)[1].Kind != "added" || (*events)[1].Note == nil || (*events)[1].Note.Path != "notes/乙.md" {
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
	seen := snapshotServiceIndex(s)
	if _, ok := seen["notes/甲.md"]; !ok || len(seen) != 1 {
		t.Errorf("source path was removed before target became readable: %v", seen)
	}
	failTarget = false
	s.pollWatch()
	if len(*events) != 2 {
		t.Fatalf("events = %+v, want removed source and added target", *events)
	}
	if (*events)[0].Kind != "removed" || (*events)[0].Path != "notes/甲.md" || (*events)[0].Note != nil {
		t.Errorf("first event = %+v, want removed notes/甲.md", (*events)[0])
	}
	if (*events)[1].Kind != "added" || (*events)[1].Path != "notes/乙.md" || (*events)[1].Note == nil || (*events)[1].Note.Path != "notes/乙.md" {
		t.Errorf("second event = %+v, want added notes/乙.md", (*events)[1])
	}
	seen = snapshotServiceIndex(s)
	if len(seen) != 1 || seen["notes/乙.md"].Path != "notes/乙.md" {
		t.Errorf("index after rename = %v, want notes/乙.md only", seen)
	}
	if res := s.SaveBody(saveOf(s, *(*events)[1].Note, "\n改名后存\n")); !res.OK {
		t.Errorf("SaveBody() after retried rename = %+v", res)
	}
	s.pollWatch()
	if len(*events) != 2 {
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
	if len(*events) != 1 || (*events)[0].Kind != "removed" || (*events)[0].Path != "notes/甲.md" || (*events)[0].Note != nil {
		t.Fatalf("events = %+v, want one removed", *events)
	}
	if seen := snapshotServiceIndex(s); len(seen) != 0 {
		t.Errorf("index still has deleted note: %v", seen)
	}
	if res := s.SaveBody(SaveInput{Path: "notes/甲.md", Body: "x", BaseMTime: 1, Gen: genOf(s)}); res.OK || res.Code != 1001 {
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

func TestExternalContentChangeAtSamePathUsesCurrentMTime(t *testing.T) {
	root := t.TempDir()
	p := filepath.Join(root, "notes", "a.md")
	writeNote(t, root, "notes/a.md", "---\nid: A\n---\n旧身份\n")
	setMTime(t, p, time.Date(2020, 1, 1, 0, 0, 0, 0, time.UTC))
	s := startWith(t, root)
	old := findNote(t, listed(t, s), "notes/a.md")
	events := captureWatch(s)
	writeNote(t, root, "notes/a.md", "---\nid: A\n---\n新身份更长\n")

	s.pollWatch()
	if len(*events) != 1 {
		t.Fatalf("events = %+v, want one updated for the same path", *events)
	}
	ev := (*events)[0]
	if ev.Kind != "updated" || ev.Gen != genOf(s) || ev.Path != "notes/a.md" || ev.Note == nil ||
		ev.Note.Path != "notes/a.md" || ev.Note.Body != "新身份更长\n" {
		t.Fatalf("event = %+v, want updated notes/a.md with the new content", ev)
	}
	seen := snapshotServiceIndex(s)
	if len(seen) != 1 || seen["notes/a.md"].Body != "新身份更长\n" {
		t.Errorf("seen = %v, want only the updated note at a.md", seen)
	}
	if res := s.SaveBody(SaveInput{Path: old.Path, Body: "\n旧请求不该写\n", BaseMTime: old.MTime, Gen: genOf(s)}); res.OK || res.Code != 2004 {
		t.Errorf("SaveBody(old mtime) = %+v, want 2004", res)
	}
	if got := readFile(t, p); !strings.Contains(got, "新身份") || strings.Contains(got, "旧请求") {
		t.Errorf("external file was changed: %q", got)
	}
	bNote := *ev.Note
	saveRes := s.SaveBody(saveOf(s, bNote, "\n新内容保存\n"))
	if !saveRes.OK {
		t.Fatalf("SaveBody(updated) = %+v, want ok", saveRes)
	}
	tags := []string{"更新后"}
	bCurrent := saveRes.Data.(note.Note)
	updated := mustUpdateMeta(t, s, MetaInput{Path: bCurrent.Path, BaseMTime: bCurrent.MTime, Gen: genOf(s), Tags: &tags})
	if updated.Path != "notes/a.md" || !slices.Equal(updated.Tags, tags) {
		t.Fatalf("UpdateMeta() = %+v, want tags updated at a.md", updated)
	}
	seen = snapshotServiceIndex(s)
	if !slices.Equal(seen["notes/a.md"].Tags, tags) {
		t.Errorf("after UpdateMeta: seen=%v", seen)
	}
	stubTrash(t, moveTrash(t))
	if res := s.Delete(refOf(s, updated)); !res.OK {
		t.Fatalf("Delete() = %+v, want ok", res)
	}
	seen = snapshotServiceIndex(s)
	if len(seen) != 0 {
		t.Errorf("after Delete: seen=%v, want empty", seen)
	}
	if _, err := os.Stat(p); !errors.Is(err, fs.ErrNotExist) {
		t.Errorf("deleted note still on disk: %v", err)
	}
}

func TestExternalContentSwapUpdatesBothPaths(t *testing.T) {
	root := t.TempDir()
	pa := filepath.Join(root, "notes", "a.md")
	pb := filepath.Join(root, "notes", "b.md")
	writeNote(t, root, "notes/a.md", "---\nid: A\n---\n甲正文\n")
	writeNote(t, root, "notes/b.md", "---\nid: B\n---\n乙正文\n")
	past := time.Date(2020, 1, 1, 0, 0, 0, 0, time.UTC)
	setMTime(t, pa, past)
	setMTime(t, pb, past)
	s := startWith(t, root)
	oldA := findNote(t, listed(t, s), "notes/a.md")
	events := captureWatch(s)
	writeNote(t, root, "notes/a.md", "---\nid: A\n---\n甲现在更长了\n")
	writeNote(t, root, "notes/b.md", "---\nid: B\n---\n乙现在更长了\n")

	s.pollWatch()
	if len(*events) != 2 {
		t.Fatalf("events = %+v, want two updated events", *events)
	}
	for i, want := range []string{"notes/a.md", "notes/b.md"} {
		ev := (*events)[i]
		if ev.Kind != "updated" || ev.Note == nil || ev.Path != want || ev.Note.Path != want || ev.Gen != genOf(s) {
			t.Errorf("event %d = %+v, want updated %s", i, ev, want)
		}
	}
	seen := snapshotServiceIndex(s)
	if len(seen) != 2 || !strings.Contains(seen["notes/a.md"].Body, "甲现在更长了") || !strings.Contains(seen["notes/b.md"].Body, "乙现在更长了") {
		t.Fatalf("seen = %v, want both paths updated", seen)
	}
	if res := s.SaveBody(SaveInput{Path: "notes/a.md", Body: "x", BaseMTime: oldA.MTime, Gen: genOf(s)}); res.OK || res.Code != 2004 {
		t.Errorf("SaveBody(stale mtime) = %+v, want 2004", res)
	}
	saved := map[string]note.Note{}
	for _, ev := range *events {
		res := s.SaveBody(saveOf(s, *ev.Note, "\n"+ev.Path+" 保存\n"))
		if !res.OK {
			t.Errorf("SaveBody(%s) = %+v, want ok", ev.Path, res)
			continue
		}
		saved[ev.Path] = res.Data.(note.Note)
	}
	tags := []string{"交换后"}
	aNow := saved["notes/a.md"]
	updated := mustUpdateMeta(t, s, MetaInput{Path: aNow.Path, BaseMTime: aNow.MTime, Gen: genOf(s), Tags: &tags})
	if updated.Path != "notes/a.md" || !slices.Equal(updated.Tags, tags) {
		t.Fatalf("UpdateMeta(a) = %+v, want tags on a.md", updated)
	}
	seen = snapshotServiceIndex(s)
	if !slices.Equal(seen["notes/a.md"].Tags, tags) {
		t.Errorf("after UpdateMeta(a): seen=%v", seen)
	}
}

func TestTwoMatchingNotesThenOneChangesExternally(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "notes/a.md", "---\nid: A\n---\n同一份\n")
	writeNote(t, root, "notes/b.md", "---\nid: A\n---\n同一份\n")
	past := time.Date(2020, 1, 1, 0, 0, 0, 0, time.UTC)
	setMTime(t, filepath.Join(root, "notes", "a.md"), past)
	setMTime(t, filepath.Join(root, "notes", "b.md"), past)
	s := startWith(t, root)
	list := listed(t, s)
	a := findNote(t, list, "notes/a.md")
	bBefore := readFile(t, filepath.Join(root, "notes", "b.md"))
	if res := s.SaveBody(SaveInput{Path: "missing.md", Body: "x", BaseMTime: a.MTime, Gen: genOf(s)}); res.OK || res.Code != 1001 {
		t.Fatalf("SaveBody with a path not in the index = %+v, want 1001", res)
	}
	if res := s.SaveBody(saveOf(s, a, "A 独立正文\n")); !res.OK {
		t.Fatalf("SaveBody(a) with its explicit path = %+v, want ok", res)
	}
	if readFile(t, filepath.Join(root, "notes", "b.md")) != bBefore {
		t.Error("SaveBody(a) changed the other file")
	}
	events := captureWatch(s)
	writeNote(t, root, "notes/b.md", "---\nid: A\n---\nB 独立了而且更长\n")
	s.pollWatch()
	seen := snapshotServiceIndex(s)
	if len(seen) != 2 || seen["notes/a.md"].Body != "A 独立正文\n" || seen["notes/b.md"].Body != "B 独立了而且更长\n" {
		t.Fatalf("seen after external change = %v", seen)
	}
	if len(*events) != 1 || (*events)[0].Kind != "updated" || (*events)[0].Path != "notes/b.md" || (*events)[0].Note == nil {
		t.Fatalf("events = %+v, want one updated at b.md", *events)
	}
	bEvent := (*events)[0].Note
	aNow := findNote(t, listed(t, s), "notes/a.md")
	if res := s.SaveBody(saveOf(s, aNow, "A 再写\n")); !res.OK {
		t.Errorf("SaveBody(a) after external change = %+v", res)
	}
	resB := s.SaveBody(saveOf(s, *bEvent, "B 可写了\n"))
	if !resB.OK {
		t.Errorf("SaveBody(b) = %+v", resB)
	}
	bCurrent := resB.Data.(note.Note)
	tags := []string{"独立"}
	got := mustUpdateMeta(t, s, MetaInput{Path: bCurrent.Path, BaseMTime: bCurrent.MTime, Gen: genOf(s), Tags: &tags})
	if got.Path != "notes/b.md" || !slices.Equal(got.Tags, tags) {
		t.Errorf("UpdateMeta(b) = %+v", got)
	}
	seen = snapshotServiceIndex(s)
	if len(seen) != 2 || !slices.Equal(seen["notes/b.md"].Tags, tags) {
		t.Errorf("after UpdateMeta(b): seen=%v", seen)
	}
	stubTrash(t, moveTrash(t))
	if res := s.Delete(refOf(s, got)); !res.OK {
		t.Fatalf("Delete(b) = %+v, want ok", res)
	}
	seen = snapshotServiceIndex(s)
	if len(seen) != 1 || seen["notes/a.md"].Path != "notes/a.md" {
		t.Errorf("after Delete(b): seen=%v, want a only", seen)
	}
}

func TestSamePathContentChangeThenDeleteLeavesNoResidue(t *testing.T) {
	root := t.TempDir()
	p := filepath.Join(root, "notes", "a.md")
	writeNote(t, root, "notes/a.md", "---\nid: A\n---\n旧正文\n")
	setMTime(t, p, time.Date(2020, 1, 1, 0, 0, 0, 0, time.UTC))
	s := startWith(t, root)
	listed(t, s)
	events := captureWatch(s)
	writeNote(t, root, "notes/a.md", "---\nid: B\n---\n换了更长的正文\n")
	s.pollWatch()
	if len(*events) != 1 || (*events)[0].Kind != "updated" || (*events)[0].Path != "notes/a.md" || (*events)[0].Note == nil {
		t.Fatalf("content change events = %+v, want one updated at notes/a.md", *events)
	}
	if err := os.Remove(p); err != nil {
		t.Fatal(err)
	}
	s.pollWatch()
	if len(*events) != 2 || (*events)[1].Kind != "removed" || (*events)[1].Path != "notes/a.md" || (*events)[1].Note != nil {
		t.Fatalf("delete events = %+v, want removed notes/a.md", *events)
	}
	seen := snapshotServiceIndex(s)
	if len(seen) != 0 {
		t.Errorf("after delete: seen=%v, want empty", seen)
	}
	if res := s.SaveBody(SaveInput{Path: "notes/a.md", Body: "x", BaseMTime: 1, Gen: genOf(s)}); res.OK || res.Code != 1001 {
		t.Errorf("SaveBody() after delete = %+v, want 1001", res)
	}
}

// 已有旧路径仍在时，外部新增的副本必须按新路径分别 added，不能合并成 updated。
func TestExternalCopyAtNewPathIsAddedSeparately(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "notes/a.md", "原篇\n")
	s := startWith(t, root)
	listed(t, s)
	events := captureWatch(s)
	writeNote(t, root, "notes/b.md", "原篇\n")

	s.pollWatch()
	if len(*events) != 1 {
		t.Fatalf("events = %+v, want one added for the copy", *events)
	}
	ev := (*events)[0]
	if ev.Kind != "added" || ev.Note == nil || ev.Note.Path != "notes/b.md" || ev.Path != "notes/b.md" {
		t.Fatalf("event = %+v, want added notes/b.md", ev)
	}
	seen := snapshotServiceIndex(s)
	if len(seen) != 2 || seen["notes/a.md"].Path != "notes/a.md" || seen["notes/b.md"].Path != "notes/b.md" {
		t.Errorf("seen = %v, want both paths", seen)
	}
	a := findNote(t, listed(t, s), "notes/a.md")
	if res := s.SaveBody(saveOf(s, a, "x")); !res.OK {
		t.Errorf("SaveBody(a) with its explicit path = %+v, want ok", res)
	}
	if res := s.SaveBody(SaveInput{Path: "missing.md", Body: "x", BaseMTime: a.MTime, Gen: genOf(s)}); res.OK || res.Code != 1001 {
		t.Errorf("SaveBody with a path not indexed = %+v, want 1001", res)
	}
	s.pollWatch()
	if len(*events) != 1 {
		t.Fatalf("copy reported again: %+v", *events)
	}
}

func TestPartialRemovalKeepsUpdatesAndAddsNewFiles(t *testing.T) {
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
			seen := snapshotServiceIndex(s)
			if len(seen) != 3 {
				t.Fatalf("seen=%v, want b, c and d", seen)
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
					if ev.Note != nil {
						t.Fatalf("removed event = %+v, want only path without note", ev)
					}
				} else if ev.Note == nil || ev.Note.Path != ev.Path || ev.Note.Body != seen[ev.Path].Body {
					t.Fatalf("event = %+v, want %s at its own path", ev, kind)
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
func TestPartialRemovalWithSameBodyNewCopyIsRemovedAndAdded(t *testing.T) {
	root := t.TempDir()
	const content = "同一正文\n"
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
	if removed.Kind != "removed" || removed.Path != "notes/a.md" || removed.Note != nil {
		t.Fatalf("first event = %+v, want removed notes/a.md", removed)
	}
	if added.Kind != "added" || added.Note == nil || added.Path != "notes/d.md" || added.Note.Path != "notes/d.md" || added.Note.Body != "同一正文\n" {
		t.Fatalf("second event = %+v, want added notes/d.md", added)
	}
	seen := snapshotServiceIndex(s)
	if len(seen) != 3 || seen["notes/b.md"].Path != "notes/b.md" || seen["notes/c.md"].Path != "notes/c.md" || seen["notes/d.md"].Path != "notes/d.md" {
		t.Errorf("seen=%v, want only b, c, d", seen)
	}
}

// 同一轮出现同一 id 的多个新路径：每个副本都要有各自的 added。
func TestMultipleNewPathsInSameRoundAreAddedSeparately(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "notes/a.md", "原篇\n")
	s := startWith(t, root)
	listed(t, s)
	events := captureWatch(s)
	writeNote(t, root, "notes/b.md", "副本一\n")
	writeNote(t, root, "notes/c.md", "副本二\n")

	s.pollWatch()
	if len(*events) != 2 {
		t.Fatalf("events = %+v, want two added copies", *events)
	}
	got := map[string]bool{}
	for _, ev := range *events {
		if ev.Kind != "added" || ev.Note == nil || ev.Path != ev.Note.Path || ev.Note.Path == "notes/a.md" {
			t.Fatalf("event = %+v, want added copy", ev)
		}
		got[ev.Note.Path] = true
	}
	if !got["notes/b.md"] || !got["notes/c.md"] {
		t.Errorf("added paths = %v, want b.md and c.md separately", got)
	}
	seen := snapshotServiceIndex(s)
	if len(seen) != 3 {
		t.Errorf("seen = %v, want three records", seen)
	}
}

// 新出现的重复 id 在同一轮落成多个路径时，也不能按 id 合并成一条 added。
func TestMultipleNewPathsInSameRoundEmitOneAddedEach(t *testing.T) {
	root := t.TempDir()
	s := startWith(t, root)
	listed(t, s)
	events := captureWatch(s)
	writeNote(t, root, "notes/甲.md", "第一份\n")
	writeNote(t, root, "notes/乙.md", "第二份\n")

	s.pollWatch()
	if len(*events) != 2 {
		t.Fatalf("events = %+v, want two added events", *events)
	}
	got := map[string]bool{}
	for _, ev := range *events {
		if ev.Kind != "added" || ev.Note == nil || ev.Path != ev.Note.Path {
			t.Fatalf("event = %+v, want added at its own path", ev)
		}
		got[ev.Path] = true
	}
	if !got["notes/甲.md"] || !got["notes/乙.md"] {
		t.Errorf("added paths = %v, want both new paths", got)
	}
	if seen := snapshotServiceIndex(s); len(seen) != 2 {
		t.Errorf("seen = %v, want two records", seen)
	}
}

func TestRenameWithNewCopyReportsBothPaths(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "notes/a.md", "原文\n")
	s := startWith(t, root)
	listed(t, s)
	events := captureWatch(s)
	if err := os.Rename(filepath.Join(root, "notes", "a.md"), filepath.Join(root, "notes", "b.md")); err != nil {
		t.Fatal(err)
	}
	writeNote(t, root, "notes/c.md", "额外副本\n")
	s.pollWatch()
	if len(*events) != 3 {
		t.Fatalf("events = %+v, want removed and two added", *events)
	}
	ev := (*events)[0]
	if ev.Kind != "removed" || ev.Path != "notes/a.md" || ev.Note != nil {
		t.Fatalf("first event = %+v, want removed notes/a.md", ev)
	}
	for i, want := range []string{"notes/b.md", "notes/c.md"} {
		e := (*events)[i+1]
		if e.Kind != "added" || e.Note == nil || e.Path != want || e.Note.Path != want {
			t.Fatalf("event %d = %+v, want added %s", i+1, e, want)
		}
	}
	seen := snapshotServiceIndex(s)
	if len(seen) != 2 || seen["notes/b.md"].Path != "notes/b.md" || seen["notes/c.md"].Path != "notes/c.md" {
		t.Errorf("seen=%v, want only b.md and c.md", seen)
	}
}

// 改名同时有新文件读不了时，本轮先报新路径 added 并保留源路径；新文件恢复后才报 removed + added。
func TestRenameWithDeferredRemovalKeepsSourceUntilOthersReadable(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "notes/a.md", "旧正文\n")
	s := startWith(t, root)
	listed(t, s)
	events := captureWatch(s)
	if err := os.Rename(filepath.Join(root, "notes", "a.md"), filepath.Join(root, "notes", "b.md")); err != nil {
		t.Fatal(err)
	}
	writeNote(t, root, "notes/c.md", "暂时读不了\n")
	failC := true
	withReadHook(t, func(path string, next func(string) ([]byte, error)) ([]byte, error) {
		if filepath.Base(path) == "c.md" && failC {
			return nil, errors.New("temporary read failure")
		}
		return next(path)
	})
	s.pollWatch()
	if len(*events) != 1 || (*events)[0].Kind != "added" || (*events)[0].Path != "notes/b.md" || (*events)[0].Note == nil || (*events)[0].Note.Path != "notes/b.md" {
		t.Fatalf("events = %+v, want only added notes/b.md while c is unreadable", *events)
	}
	seen := snapshotServiceIndex(s)
	if _, ok := seen["notes/a.md"]; !ok || len(seen) != 2 {
		t.Errorf("seen = %v, want source kept alongside added target", seen)
	}
	failC = false
	s.pollWatch()
	if len(*events) != 3 {
		t.Fatalf("events after c was readable = %+v, want added b, removed a, added c", *events)
	}
	if (*events)[1].Kind != "removed" || (*events)[1].Path != "notes/a.md" || (*events)[1].Note != nil ||
		(*events)[2].Kind != "added" || (*events)[2].Path != "notes/c.md" || (*events)[2].Note == nil {
		t.Fatalf("events after c was readable = %+v, want removed a then added c", *events)
	}
	seen = snapshotServiceIndex(s)
	if len(seen) != 2 || seen["notes/b.md"].Path != "notes/b.md" || seen["notes/c.md"].Path != "notes/c.md" {
		t.Errorf("seen = %v, want b.md and c.md", seen)
	}
	if _, ok := seen["notes/a.md"]; ok {
		t.Errorf("seen still has the old path: %v", seen)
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
