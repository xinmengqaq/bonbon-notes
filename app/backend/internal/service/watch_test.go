package service

import (
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"tangzhi/internal/note"
)

const fullNote = "---\n" +
	"id: 7f3a2c\n" +
	"created: 2026-12-01T09:00:00Z\n" +
	"updated: 2026-12-11T14:20:00Z\n" +
	"tags: [日记, 家里]\n" +
	"---\n\n旧正文\n"

func captureWatch(s *Service) *[]WatchEvent {
	var events []WatchEvent
	s.emitChange = func(ev WatchEvent) {
		events = append(events, ev)
	}
	return &events
}

func TestOwnWritesDoNotEmitWatchEvents(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "notes/三月.md", fullNote)
	setMTime(t, filepath.Join(root, "notes", "三月.md"), time.Date(2020, 1, 1, 0, 0, 0, 0, time.UTC))
	s := startWith(t, root)
	events := captureWatch(s)
	n := findNote(t, listed(t, s), "notes/三月.md")

	first := s.SaveBody(saveOf(s, n, "\n第一版\n"))
	if !first.OK {
		t.Fatalf("SaveBody() = %+v", first)
	}
	n = first.Data.(note.Note)
	s.pollWatch()

	tags := []string{"新标签"}
	n = mustUpdateMeta(t, s, MetaInput{ID: n.ID, Path: n.Path, BaseMTime: n.MTime, Gen: genOf(s), Tags: &tags})
	s.pollWatch()

	title := "四月"
	n = mustUpdateMeta(t, s, MetaInput{ID: n.ID, Path: n.Path, BaseMTime: n.MTime, Gen: genOf(s), Title: &title})
	s.pollWatch()

	n = mustUpdateMeta(t, s, MetaInput{ID: n.ID, Path: n.Path, BaseMTime: n.MTime, Gen: genOf(s), Cover: &CoverInput{Data: b64(coverPNG(t, 4, 4, true))}})
	s.pollWatch()

	createdTitle := "新篇"
	mustCreate(t, s, MetaInput{Title: &createdTitle})
	s.pollWatch()

	dup := mustDuplicate(t, s, n)
	if res := s.SaveImage(imageOf(s, n, b64(coverPNG(t, 4, 4, true)))); !res.OK {
		t.Fatalf("SaveImage() = %+v", res)
	}
	s.pollWatch()

	stubTrash(t, moveTrash(t))
	if res := s.Delete(refOf(s, dup)); !res.OK {
		t.Fatalf("Delete() = %+v", res)
	}
	s.pollWatch()

	// 再存一次改名后的正文，确认保存成功返回的 mtime 仍是下一次保存的令牌。
	if res := s.SaveBody(saveOf(s, n, "\n第二版\n")); !res.OK {
		t.Fatalf("SaveBody() after rename = %+v", res)
	}
	s.pollWatch()
	if len(*events) != 0 {
		t.Fatalf("own writes produced external events: %+v", *events)
	}
}

func mustFindMTime(t *testing.T, s *Service, id string) int64 {
	t.Helper()
	for _, n := range listed(t, s) {
		if n.ID == id {
			return n.MTime
		}
	}
	t.Fatalf("id %q is not listed", id)
	return 0
}

func TestExternalBodyChangeEmitsUpdatedOnce(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "notes/三月.md", fullNote)
	setMTime(t, filepath.Join(root, "notes", "三月.md"), time.Date(2020, 1, 1, 0, 0, 0, 0, time.UTC))
	s := startWith(t, root)
	events := captureWatch(s)
	old := findNote(t, listed(t, s), "notes/三月.md")

	writeNote(t, root, "notes/三月.md", "---\nid: 7f3a2c\ncreated: 2026-12-01T09:00:00Z\nupdated: 2026-12-11T14:20:00Z\ntags: [日记, 家里]\n---\n\n外部改过的正文\n")
	setMTime(t, filepath.Join(root, "notes", "三月.md"), time.Date(2030, 1, 1, 0, 0, 0, 0, time.UTC))

	s.pollWatch()
	if len(*events) != 1 {
		t.Fatalf("events = %+v, want one update", *events)
	}
	ev := (*events)[0]
	if ev.Kind != "updated" || ev.Note == nil || ev.Note.Path != "notes/三月.md" || ev.Note.Body != "\n外部改过的正文\n" {
		t.Fatalf("event = %+v", ev)
	}

	// 下一轮不重复推；旧的 baseMtime 仍会被 SaveBody 拒绝，不会覆盖外部正文。
	s.pollWatch()
	if len(*events) != 1 {
		t.Fatalf("the same change was reported again: %+v", *events)
	}
	res := s.SaveBody(SaveInput{ID: old.ID, Path: old.Path, Body: "\n旧草稿\n", BaseMTime: old.MTime, Gen: genOf(s)})
	if res.OK || res.Code != 2004 {
		t.Fatalf("SaveBody() with stale mtime = %+v, want 2004", res)
	}
	if after := readFile(t, filepath.Join(root, "notes", "三月.md")); after == "" || after == fullNote {
		t.Errorf("the external file was overwritten: %q", after)
	}
}

func TestExternalSameContentRewriteIsNotPushed(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "notes/三月.md", fullNote)
	setMTime(t, filepath.Join(root, "notes", "三月.md"), time.Date(2020, 1, 1, 0, 0, 0, 0, time.UTC))
	s := startWith(t, root)
	events := captureWatch(s)
	listed(t, s)

	// 别的程序把同一个文件原样重写了一遍，只换了 mtime。
	writeNote(t, root, "notes/三月.md", fullNote)
	setMTime(t, filepath.Join(root, "notes", "三月.md"), time.Date(2030, 1, 1, 0, 0, 0, 0, time.UTC))

	s.pollWatch()
	if len(*events) != 0 {
		t.Fatalf("a same-content rewrite was pushed: %+v", *events)
	}
}

func TestExternalMetadataChangeIsPushed(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "notes/三月.md", fullNote)
	setMTime(t, filepath.Join(root, "notes", "三月.md"), time.Date(2020, 1, 1, 0, 0, 0, 0, time.UTC))
	s := startWith(t, root)
	events := captureWatch(s)
	listed(t, s)

	writeNote(t, root, "notes/三月.md", "---\nid: 7f3a2c\ncreated: 2026-12-01T09:00:00Z\nupdated: 2026-12-11T14:20:00Z\ntags: [新标签]\n---\n\n旧正文\n")
	setMTime(t, filepath.Join(root, "notes", "三月.md"), time.Date(2030, 1, 1, 0, 0, 0, 0, time.UTC))

	s.pollWatch()
	if len(*events) != 1 || (*events)[0].Kind != "updated" {
		t.Fatalf("events = %+v, want one update", *events)
	}
	if got := (*events)[0].Note; got == nil || !slices.Equal(got.Tags, []string{"新标签"}) {
		t.Fatalf("event note = %+v, want the new tags", got)
	}
}

func TestExternalAddIsAddedToTheIndex(t *testing.T) {
	root := t.TempDir()
	s := startWith(t, root)
	events := captureWatch(s)
	listed(t, s)

	writeNote(t, root, "notes/新篇.md", "---\nid: newone\ncreated: 2026-12-01T09:00:00Z\nupdated: 2026-12-01T09:00:00Z\n---\n\n新来的\n")

	s.pollWatch()
	if len(*events) != 1 || (*events)[0].Kind != "added" || (*events)[0].Note == nil || (*events)[0].Note.ID != "newone" {
		t.Fatalf("events = %+v, want one added", *events)
	}
	added := (*events)[0].Note
	if res := s.SaveBody(saveOf(s, *added, "\n存进新篇\n")); !res.OK {
		t.Errorf("SaveBody() on an externally added note = %+v", res)
	}
}

func TestExternalDeleteIsRemovedFromTheIndex(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "notes/三月.md", fullNote)
	setMTime(t, filepath.Join(root, "notes", "三月.md"), time.Date(2020, 1, 1, 0, 0, 0, 0, time.UTC))
	s := startWith(t, root)
	events := captureWatch(s)
	n := findNote(t, listed(t, s), "notes/三月.md")

	if err := os.Remove(filepath.Join(root, "notes", "三月.md")); err != nil {
		t.Fatal(err)
	}
	s.pollWatch()
	if len(*events) != 1 {
		t.Fatalf("events = %+v, want one removed", *events)
	}
	ev := (*events)[0]
	if ev.Kind != "removed" || ev.ID != n.ID || ev.Path != "notes/三月.md" || ev.Note != nil {
		t.Fatalf("event = %+v", ev)
	}
	if res := s.SaveBody(SaveInput{ID: n.ID, Path: n.Path, Body: "\n不该写回\n", BaseMTime: n.MTime, Gen: genOf(s)}); res.OK || res.Code != 1001 {
		t.Fatalf("SaveBody() on an externally deleted note = %+v, want 1001", res)
	}
	if _, err := os.Stat(filepath.Join(root, "notes", "三月.md")); !os.IsNotExist(err) {
		t.Errorf("the deleted path came back: %v", err)
	}
}

func TestExternalRenameSameIDIsOneUpdatedEvent(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "notes/三月.md", fullNote)
	setMTime(t, filepath.Join(root, "notes", "三月.md"), time.Date(2020, 1, 1, 0, 0, 0, 0, time.UTC))
	s := startWith(t, root)
	events := captureWatch(s)
	listed(t, s)

	oldPath := filepath.Join(root, "notes", "三月.md")
	newPath := filepath.Join(root, "notes", "四月.md")
	if err := os.Rename(oldPath, newPath); err != nil {
		t.Fatal(err)
	}

	s.pollWatch()
	if len(*events) != 1 {
		t.Fatalf("events = %+v, want one update for the rename", *events)
	}
	ev := (*events)[0]
	if ev.Kind != "updated" || ev.Gen != genOf(s) || ev.Note == nil || ev.Note.ID != "7f3a2c" ||
		ev.Note.Path != "notes/四月.md" || ev.Path != "notes/四月.md" || ev.PreviousPath != "notes/三月.md" {
		t.Fatalf("event = %+v, want updated with previousPath notes/三月.md", ev)
	}
	if _, seen := snapshotServiceIndex(s); len(seen) != 1 || seen["notes/四月.md"].ID != "7f3a2c" {
		t.Errorf("seen after same-id rename = %v, want only the new path", seen)
	}
	if res := s.SaveBody(SaveInput{ID: ev.Note.ID, Path: "notes/三月.md", Body: "x", BaseMTime: ev.Note.MTime, Gen: genOf(s)}); res.OK || res.Code != 1001 {
		t.Errorf("SaveBody(old path after rename) = %+v, want 1001", res)
	}
	if res := s.SaveBody(saveOf(s, *ev.Note, "\n改名后保存\n")); !res.OK {
		t.Errorf("SaveBody() after external rename = %+v", res)
	}
	if got := findNote(t, listed(t, s), "notes/四月.md"); got.ID != "7f3a2c" {
		t.Errorf("List after rename = %+v", got)
	}
}

func TestExternalRenameWithoutIDIsRemovedAndAdded(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "notes/三月.md", "没有 frontmatter 的正文\n")
	setMTime(t, filepath.Join(root, "notes", "三月.md"), time.Date(2020, 1, 1, 0, 0, 0, 0, time.UTC))
	s := startWith(t, root)
	events := captureWatch(s)
	old := findNote(t, listed(t, s), "notes/三月.md")

	if err := os.Rename(filepath.Join(root, "notes", "三月.md"), filepath.Join(root, "notes", "四月.md")); err != nil {
		t.Fatal(err)
	}

	s.pollWatch()
	if len(*events) != 2 {
		t.Fatalf("events = %+v, want one added and one removed", *events)
	}
	kinds := []string{(*events)[0].Kind, (*events)[1].Kind}
	if !slices.Contains(kinds, "added") || !slices.Contains(kinds, "removed") {
		t.Fatalf("events = %+v, want added and removed", *events)
	}
	for _, ev := range *events {
		if ev.Kind == "removed" && (ev.ID != old.ID || ev.Path != "notes/三月.md") {
			t.Errorf("removed event = %+v", ev)
		}
		if ev.Kind == "added" && (ev.Note == nil || ev.Note.Path != "notes/四月.md") {
			t.Errorf("added event = %+v", ev)
		}
	}
}

// 新建/复制后自己的写覆盖基线：第一次轮询前就被外部删除/改名或覆盖，事件、索引与 seen 都要正确。
func TestOwnNewNoteLifecycleHandlesImmediateExternalChanges(t *testing.T) {
	for _, op := range []string{"create", "duplicate"} {
		for _, action := range []string{"delete", "rename", "overwrite"} {
			t.Run(op+"/"+action, func(t *testing.T) {
				root := t.TempDir()
				if op == "duplicate" {
					writeNote(t, root, "notes/源.md", "---\nid: src\ncreated: 2026-12-01T09:00:00Z\nupdated: 2026-12-01T09:00:00Z\n---\n源正文\n")
				}
				s := startWith(t, root)
				var n note.Note
				if op == "duplicate" {
					src := findNote(t, listed(t, s), "notes/源.md")
					n = mustDuplicate(t, s, src)
				} else {
					title := "新篇"
					n = mustCreate(t, s, MetaInput{Title: &title})
				}
				events := captureWatch(s)
				full := filepath.Join(root, filepath.FromSlash(n.Path))

				switch action {
				case "delete":
					if err := os.Remove(full); err != nil {
						t.Fatal(err)
					}
					s.pollWatch()
					if len(*events) != 1 || (*events)[0].Kind != "removed" || (*events)[0].ID != n.ID || (*events)[0].Path != n.Path {
						t.Fatalf("events = %+v, want one removed for the new note", *events)
					}
					paths, seen := snapshotServiceIndex(s)
					if len(paths[n.ID]) != 0 {
						t.Errorf("after immediate external delete: paths=%v, new id still indexed", paths)
					}
					if _, ok := seen[n.Path]; ok {
						t.Errorf("after immediate external delete: seen still has %s: %v", n.Path, seen)
					}
					if op == "create" && (len(paths) != 0 || len(seen) != 0) {
						t.Errorf("after immediate external delete: paths=%v seen=%v, want empty", paths, seen)
					}
					if op == "duplicate" && (len(seen) != 1 || seen["notes/源.md"].ID != "src") {
						t.Errorf("after immediate external delete of duplicate: seen=%v, want only source", seen)
					}
					if res := s.SaveBody(saveOf(s, n, "x")); res.OK || res.Code != 1001 {
						t.Errorf("SaveBody() after immediate delete = %+v, want 1001", res)
					}
				case "rename":
					newRel := "外部改名.md"
					if err := os.Rename(full, filepath.Join(root, "外部改名.md")); err != nil {
						t.Fatal(err)
					}
					s.pollWatch()
					if len(*events) != 1 || (*events)[0].Kind != "updated" || (*events)[0].Note == nil || (*events)[0].Note.ID != n.ID || (*events)[0].Note.Path != newRel {
						t.Fatalf("events = %+v, want one updated at the new path", *events)
					}
					paths, seen := snapshotServiceIndex(s)
					if !slices.Equal(paths[n.ID], []string{newRel}) {
						t.Errorf("paths after immediate rename = %v, want only %s", paths, newRel)
					}
					if seen[newRel].ID != n.ID {
						t.Errorf("seen after immediate rename = %v, want new path for new id", seen)
					}
					if op == "create" && len(seen) != 1 {
						t.Errorf("seen after immediate rename = %v, want only new path", seen)
					}
					if op == "duplicate" && (len(seen) != 2 || seen["notes/源.md"].ID != "src") {
						t.Errorf("seen after immediate rename of duplicate = %v, want source plus new path", seen)
					}
					if res := s.SaveBody(saveOf(s, *(*events)[0].Note, "\n改名后保存\n")); !res.OK {
						t.Errorf("SaveBody() after immediate rename = %+v", res)
					}
				case "overwrite":
					writeNote(t, root, n.Path, "---\nid: "+n.ID+"\n---\n外部紧接着覆盖的新正文\n")
					at := savedAt.Add(2 * time.Hour)
					setMTime(t, full, at)
					s.pollWatch()
					if len(*events) != 1 || (*events)[0].Kind != "updated" || (*events)[0].Note == nil || !strings.Contains((*events)[0].Note.Body, "外部紧接着覆盖") {
						t.Fatalf("events = %+v, want one updated with the external body", *events)
					}
					paths, seen := snapshotServiceIndex(s)
					if !slices.Equal(paths[n.ID], []string{n.Path}) || !strings.Contains(seen[n.Path].Body, "外部紧接着覆盖") {
						t.Errorf("after immediate overwrite: paths=%v seen=%v", paths, seen)
					}
					if res := s.SaveBody(SaveInput{ID: n.ID, Path: n.Path, Body: "x", BaseMTime: n.MTime, Gen: genOf(s)}); res.OK || res.Code != 2004 {
						t.Errorf("SaveBody() with stale mtime after overwrite = %+v, want 2004", res)
					}
				}
				s.pollWatch()
				if len(*events) != 1 {
					t.Fatalf("change reported again: %+v", *events)
				}
			})
		}
	}
}

func TestWatchFollowsTheNewRootWithoutLeakingOldEvents(t *testing.T) {
	first, second := t.TempDir(), t.TempDir()
	writeNote(t, first, "notes/旧库.md", "---\nid: old\n---\n旧\n")
	writeNote(t, second, "notes/新库.md", "---\nid: new\n---\n新\n")
	s := startWith(t, first)
	events := captureWatch(s)
	listed(t, s)

	s.setRoot(second)
	writeNote(t, first, "notes/旧库.md", "---\nid: old\n---\n旧库被改了\n")
	writeNote(t, first, "notes/旧库新增.md", "---\nid: old2\n---\n旧库新增\n")
	s.pollWatch()
	if len(*events) != 0 {
		t.Fatalf("old-root changes leaked after switching roots: %+v", *events)
	}

	writeNote(t, second, "notes/新库新增.md", "---\nid: new2\n---\n新库新增\n")
	s.pollWatch()
	if len(*events) != 1 || (*events)[0].Kind != "added" || (*events)[0].Note == nil || (*events)[0].Note.Path != "notes/新库新增.md" {
		t.Fatalf("events = %+v, want only the new root's add", *events)
	}
}
