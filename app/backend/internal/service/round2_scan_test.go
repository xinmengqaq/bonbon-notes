package service

import (
	"os"
	"path/filepath"
	"slices"
	"testing"

	"tangzhi/internal/note"
)

func listPaths(notes []note.Note) []string {
	paths := make([]string, 0, len(notes))
	for _, n := range notes {
		paths = append(paths, n.Path)
	}
	slices.Sort(paths)
	return paths
}

func TestScanExcludesRootAppDirsConsistentlyInListAndWatch(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "media/旧附件.md", "---\nid: legacy-media\n---\n旧附件\n")
	writeNote(t, root, ".bonbon-notes/media/内部.md", "---\nid: app-media\n---\n内部\n")
	writeNote(t, root, "archive/media/笔记.md", "---\nid: nested-media\n---\n嵌套附件目录笔记\n")
	writeNote(t, root, "notes/covers/说明.md", "---\nid: nested-covers\n---\n嵌套封面目录笔记\n")
	s := startWith(t, root)
	events := captureWatch(s)

	first := listPaths(listed(t, s))
	want := []string{"archive/media/笔记.md", "notes/covers/说明.md"}
	if !slices.Equal(first, want) {
		t.Fatalf("List paths = %v, want %v", first, want)
	}

	// 根级应用目录里的新增/编辑永远不列库也不报变化；首次 List 与后续轮询对同一路径结论一致。
	writeNote(t, root, "media/旧附件.md", "---\nid: legacy-media\n---\n改了旧附件\n")
	writeNote(t, root, "media/新增附件.md", "---\nid: new-media\n---\n新增\n")
	writeNote(t, root, ".bonbon-notes/media/内部.md", "---\nid: app-media\n---\n改了内部\n")
	writeNote(t, root, "covers/封面.md", "---\nid: old-cover\n---\n封面\n")
	s.pollWatch()
	if len(*events) != 0 {
		t.Fatalf("excluded-root changes produced events: %+v", *events)
	}
	if got := listPaths(listed(t, s)); !slices.Equal(got, want) {
		t.Errorf("List paths after excluded edits = %v, want %v", got, want)
	}

	// 嵌套同名目录在 List 与 watch 中都照常收录、编辑、新增和删除。
	writeNote(t, root, "archive/media/笔记.md", "---\nid: nested-media\n---\n嵌套附件目录笔记改长了\n")
	s.pollWatch()
	if len(*events) != 1 || (*events)[0].Kind != "updated" || (*events)[0].Note == nil || (*events)[0].Note.Path != "archive/media/笔记.md" {
		t.Fatalf("edit events = %+v, want one updated for the nested note", *events)
	}
	if _, seen := snapshotServiceIndex(s); seen["archive/media/笔记.md"].Body != "嵌套附件目录笔记改长了\n" {
		t.Errorf("watch index body = %q", seen["archive/media/笔记.md"].Body)
	}
	if body := findNote(t, listed(t, s), "archive/media/笔记.md").Body; body != "嵌套附件目录笔记改长了\n" {
		t.Errorf("List body = %q", body)
	}

	writeNote(t, root, "notes/子目录/新篇.md", "---\nid: nested-new\n---\n普通嵌套新增\n")
	s.pollWatch()
	if len(*events) != 2 || (*events)[1].Kind != "added" || (*events)[1].Note == nil || (*events)[1].Note.Path != "notes/子目录/新篇.md" {
		t.Fatalf("add events = %+v, want one added for the nested note", *events)
	}
	if paths, seen := snapshotServiceIndex(s); !slices.Equal(paths["nested-new"], []string{"notes/子目录/新篇.md"}) || seen["notes/子目录/新篇.md"].ID != "nested-new" {
		t.Errorf("watch index after nested add: paths=%v seen=%v", paths, seen)
	}
	if got := listPaths(listed(t, s)); !slices.Equal(got, []string{"archive/media/笔记.md", "notes/covers/说明.md", "notes/子目录/新篇.md"}) {
		t.Errorf("List paths after nested add = %v", got)
	}

	if err := os.Remove(filepath.Join(root, "notes", "子目录", "新篇.md")); err != nil {
		t.Fatal(err)
	}
	s.pollWatch()
	if len(*events) != 3 || (*events)[2].Kind != "removed" || (*events)[2].Path != "notes/子目录/新篇.md" {
		t.Fatalf("delete events = %+v, want one removed for the nested note", *events)
	}
	if paths, seen := snapshotServiceIndex(s); len(paths["nested-new"]) != 0 || len(seen) != 2 {
		t.Errorf("watch index after nested delete: paths=%v seen=%v", paths, seen)
	}
	if got := listPaths(listed(t, s)); !slices.Equal(got, want) {
		t.Errorf("List paths after nested delete = %v, want %v", got, want)
	}
}

func TestScanErrorKeepsTheIndexAndRecoversOnRetry(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "notes/甲.md", "---\nid: a\n---\n甲旧正文\n")
	s := startWith(t, root)
	if notes := listed(t, s); len(notes) != 1 {
		t.Fatalf("setup List() = %v", notes)
	}
	events := captureWatch(s)
	pathsBefore, seenBefore := snapshotServiceIndex(s)
	moved := root + ".unavailable"
	if err := os.Rename(root, moved); err != nil {
		t.Fatal(err)
	}

	if res := s.List(); res.OK {
		t.Fatalf("List() with unavailable root = %+v, want failure", res)
	}
	assertServiceIndexUnchanged(t, s, pathsBefore, seenBefore)
	s.pollWatch()
	if len(*events) != 0 {
		t.Fatalf("failed scan emitted events: %+v", *events)
	}
	assertServiceIndexUnchanged(t, s, pathsBefore, seenBefore)

	if err := os.Rename(moved, root); err != nil {
		t.Fatal(err)
	}
	writeNote(t, root, "notes/甲.md", "---\nid: a\n---\n甲恢复后的新正文\n")
	s.pollWatch()
	if len(*events) != 1 || (*events)[0].Kind != "updated" || (*events)[0].Note == nil || (*events)[0].Note.Body != "甲恢复后的新正文\n" {
		t.Fatalf("events after recovery = %+v, want one updated with the new body", *events)
	}
	if notes := listed(t, s); len(notes) != 1 || notes[0].Body != "甲恢复后的新正文\n" {
		t.Errorf("List after recovery = %v", notes)
	}
}
