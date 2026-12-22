package service

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	json "encoding/json/v2"

	"tangzhi/internal/note"
)

func folderDeleteTargetOf(t *testing.T, s *Service, path string) DeleteItemTarget {
	t.Helper()
	data := inspectFolderOf(t, s, path)
	return DeleteItemTarget{Kind: "folder", Path: path, Fingerprint: data.Fingerprint}
}

func noteDeleteTargetOf(n note.Note) DeleteItemTarget {
	return DeleteItemTarget{ID: n.ID, Path: n.Path, BaseMTime: n.MTime}
}

func TestDeleteItemsDeletesFolderContentsAndCleansIndex(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "工作/周一.md", "---\nid: a1\n---\n周一\n")
	writeNote(t, root, "工作/会议/周二.md", "---\nid: b2\n---\n周二\n")
	if err := writeBytes(filepath.Join(root, "工作", "图片.png"), []byte("png"), 0o666); err != nil {
		t.Fatal(err)
	}
	mkdirIn(t, root, "工作/空子目录", "保留夹")
	writeNote(t, root, "保留.md", "---\nid: keep\n---\n保留\n")
	s := startWith(t, root)
	listed(t, s)
	events := captureWatch(s)
	calls := stubTrash(t, moveTrash(t))

	target := folderDeleteTargetOf(t, s, "工作")
	res := s.DeleteItems(DeleteItemsInput{Gen: genOf(s), Items: []DeleteItemTarget{target}})
	if !res.OK || res.Op != "" {
		t.Fatalf("DeleteItems(folder) = %+v, want ok", res)
	}
	data := res.Data.(DeleteItemsData)
	wantDeleted := []DeletedItem{{Path: "工作", Kind: "folder"}}
	if !slices.Equal(data.Deleted, wantDeleted) {
		t.Errorf("deleted = %v, want %v", data.Deleted, wantDeleted)
	}
	wantCalls := []string{filepath.Join(root, "工作")}
	if !slices.Equal(*calls, wantCalls) {
		t.Errorf("trash received %v, want only the folder once: %v", *calls, wantCalls)
	}
	if _, err := os.Lstat(filepath.Join(root, "工作")); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("folder still exists after delete: %v", err)
	}
	if got := readFile(t, filepath.Join(root, "保留.md")); !strings.Contains(got, "保留") {
		t.Errorf("survivor changed: %q", got)
	}
	paths, seen := snapshotServiceIndex(s)
	if len(paths) != 1 || len(seen) != 1 || !slices.Equal(paths["keep"], []string{"保留.md"}) {
		t.Errorf("index after folder delete: paths=%v seen=%v", paths, seen)
	}
	if got := listPaths(listed(t, s)); !slices.Equal(got, []string{"保留.md"}) {
		t.Errorf("List paths after folder delete = %v, want only survivor", got)
	}
	s.pollWatch()
	if len(*events) != 0 {
		t.Errorf("own folder delete produced external events: %+v", *events)
	}
}

func TestDeleteItemsProcessesFoldersFirstAndReportsTopMostOnly(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "工作/会议/周一.md", "---\nid: a1\n---\n周一\n")
	writeNote(t, root, "工作/周二.md", "---\nid: a2\n---\n周二\n")
	writeNote(t, root, "外部.md", "---\nid: b2\n---\n外部\n")
	s := startWith(t, root)
	list := listed(t, s)
	events := captureWatch(s)
	calls := stubTrash(t, moveTrash(t))
	parent := folderDeleteTargetOf(t, s, "工作")
	child := folderDeleteTargetOf(t, s, "工作/会议")
	inside := noteDeleteTargetOf(findNote(t, list, "工作/会议/周一.md"))
	outside := noteDeleteTargetOf(findNote(t, list, "外部.md"))

	// 请求顺序故意把笔记放在前面；后端独立归并：只回收父文件夹 + 外部笔记，夹内笔记与子文件夹不重复处理。
	res := s.DeleteItems(DeleteItemsInput{Gen: genOf(s), Items: []DeleteItemTarget{inside, outside, child, parent}})
	if !res.OK || res.Op != "" {
		t.Fatalf("DeleteItems(mixed) = %+v, want ok", res)
	}
	data := res.Data.(DeleteItemsData)
	wantDeleted := []DeletedItem{{Path: "工作", Kind: "folder"}, {ID: outside.ID, Path: "外部.md"}}
	if !slices.Equal(data.Deleted, wantDeleted) {
		t.Errorf("deleted = %v, want %v", data.Deleted, wantDeleted)
	}
	wantCalls := []string{filepath.Join(root, "工作"), filepath.Join(root, "外部.md")}
	if !slices.Equal(*calls, wantCalls) {
		t.Errorf("trash calls = %v, want folder first then outside note: %v", *calls, wantCalls)
	}
	for _, rel := range []string{"工作", "外部.md"} {
		if _, err := os.Lstat(filepath.Join(root, filepath.FromSlash(rel))); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("%s still exists: %v", rel, err)
		}
	}
	if paths, seen := snapshotServiceIndex(s); len(paths) != 0 || len(seen) != 0 {
		t.Errorf("index after mixed delete: paths=%v seen=%v, want empty", paths, seen)
	}
	s.pollWatch()
	if len(*events) != 0 {
		t.Errorf("own mixed delete produced external events: %+v", *events)
	}
}

func TestDeleteItemsFolderRejectsChangedFingerprint(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "工作/甲.md", "---\nid: a1\n---\n甲\n")
	writeNote(t, root, "工作/乙.md", "---\nid: b2\n---\n乙\n")
	writeNote(t, root, "外部.md", "---\nid: c3\n---\n外部\n")
	s := startWith(t, root)
	list := listed(t, s)
	pathsBefore, seenBefore := snapshotServiceIndex(s)
	folder := folderDeleteTargetOf(t, s, "工作")
	outside := noteDeleteTargetOf(findNote(t, list, "外部.md"))
	// 确认后外部往目录里放了新文件：锁内重算指纹对不上，整批一篇不动。
	if err := writeBytes(filepath.Join(root, "工作", "新文件.txt"), []byte("new"), 0o666); err != nil {
		t.Fatal(err)
	}
	calls := stubTrash(t, func(string) (string, error) {
		return "", errors.New("unexpected trash call")
	})
	res := s.DeleteItems(DeleteItemsInput{Gen: genOf(s), Items: []DeleteItemTarget{outside, folder}})
	if res.OK || res.Code != 2004 || res.Op != "DeleteItems" || res.Data != nil {
		t.Fatalf("DeleteItems(changed folder) = %+v, want 2004", res)
	}
	if res.Detail != "工作" {
		t.Errorf("detail = %q, want folder path 工作", res.Detail)
	}
	if len(*calls) != 0 {
		t.Errorf("trash was called with %v", *calls)
	}
	for _, rel := range []string{"工作/甲.md", "工作/乙.md", "工作/新文件.txt", "外部.md"} {
		if _, err := os.Stat(filepath.Join(root, filepath.FromSlash(rel))); err != nil {
			t.Errorf("%s is gone: %v", rel, err)
		}
	}
	assertServiceIndexUnchanged(t, s, pathsBefore, seenBefore)
}

func TestDeleteItemsFolderRejectsJunction(t *testing.T) {
	root := t.TempDir()
	outside := t.TempDir()
	mkdirIn(t, root, "工作", "真实夹")
	writeNote(t, root, "工作/甲.md", "---\nid: a1\n---\n甲\n")
	writeNote(t, outside, "外.md", "---\nid: out\n---\n外\n")
	s := startWith(t, root)
	gen := genOf(s)

	targetJunction := filepath.Join(root, "夹链接")
	if err := exec.Command("cmd", "/c", "mklink", "/J", targetJunction, filepath.Join(root, "真实夹")).Run(); err != nil {
		t.Skipf("cannot create junction: %v", err)
	}
	t.Cleanup(func() { _ = os.Remove(targetJunction) })
	res := s.InspectFolder(InspectFolderInput{Path: "夹链接", Gen: gen})
	if res.OK || res.Code != 1006 || res.Detail != "夹链接" {
		t.Fatalf("InspectFolder(junction target) = %+v, want 1006 detail 夹链接", res)
	}

	innerJunction := filepath.Join(root, "工作", "逃逸")
	if err := exec.Command("cmd", "/c", "mklink", "/J", innerJunction, outside).Run(); err != nil {
		t.Skipf("cannot create junction: %v", err)
	}
	t.Cleanup(func() { _ = os.Remove(innerJunction) })
	calls := stubTrash(t, func(string) (string, error) {
		return "", errors.New("unexpected trash call")
	})
	res = s.DeleteItems(DeleteItemsInput{Gen: gen, Items: []DeleteItemTarget{{
		Kind: "folder", Path: "工作", Fingerprint: "not-verified",
	}}})
	if res.OK || res.Code != 1006 || res.Op != "DeleteItems" || res.Detail != "工作" {
		t.Fatalf("DeleteItems(folder with junction) = %+v, want 1006 detail 工作", res)
	}
	res = s.DeleteItems(DeleteItemsInput{Gen: gen, Items: []DeleteItemTarget{{
		Kind: "folder", Path: "夹链接", Fingerprint: "not-verified",
	}}})
	if res.OK || res.Code != 1006 || res.Op != "DeleteItems" || res.Detail != "夹链接" {
		t.Fatalf("DeleteItems(junction target) = %+v, want 1006 detail 夹链接", res)
	}
	if len(*calls) != 0 {
		t.Errorf("trash was called with %v", *calls)
	}
	if _, err := os.Stat(filepath.Join(root, "工作", "甲.md")); err != nil {
		t.Errorf("folder content is gone: %v", err)
	}
	if _, err := os.Stat(filepath.Join(outside, "外.md")); err != nil {
		t.Errorf("junction target is gone: %v", err)
	}
}

func TestDeleteItemsFolderRollsBackWhenTrashRejected(t *testing.T) {
	t.Run("single folder rejected", func(t *testing.T) {
		root := t.TempDir()
		writeNote(t, root, "工作/甲.md", "---\nid: a1\n---\n甲\n")
		s := startWith(t, root)
		target := folderDeleteTargetOf(t, s, "工作")
		calls := stubTrash(t, func(string) (string, error) {
			return "", errors.New("no recycle bin")
		})
		res := s.DeleteItems(DeleteItemsInput{Gen: genOf(s), Items: []DeleteItemTarget{target}})
		if res.OK || res.Code != 5002 || res.Op != "DeleteItems" {
			t.Fatalf("DeleteItems(rejected first) = %+v, want 5002", res)
		}
		if len(*calls) != 1 {
			t.Errorf("trash calls = %v, want one attempt", *calls)
		}
		if got := readFile(t, filepath.Join(root, "工作", "甲.md")); !strings.Contains(got, "甲") {
			t.Errorf("folder content changed: %q", got)
		}
	})

	t.Run("second folder rejected restores first", func(t *testing.T) {
		root := t.TempDir()
		writeNote(t, root, "甲夹/一.md", "---\nid: a1\n---\n一\n")
		writeNote(t, root, "乙夹/二.md", "---\nid: b2\n---\n二\n")
		s := startWith(t, root)
		listed(t, s)
		pathsBefore, seenBefore := snapshotServiceIndex(s)
		first := folderDeleteTargetOf(t, s, "甲夹")
		second := folderDeleteTargetOf(t, s, "乙夹")
		trashDir := t.TempDir()
		var calls []string
		old := trashItem
		trashItem = func(p string) (string, error) {
			calls = append(calls, p)
			if filepath.Base(p) == "乙夹" {
				return "", errors.New("no recycle bin")
			}
			dst := filepath.Join(trashDir, filepath.Base(p))
			if err := os.Rename(p, dst); err != nil {
				return "", err
			}
			return dst, nil
		}
		t.Cleanup(func() { trashItem = old })

		res := s.DeleteItems(DeleteItemsInput{Gen: genOf(s), Items: []DeleteItemTarget{first, second}})
		if res.OK || res.Code != 2007 || res.Op != "DeleteItems" || res.Detail != "" {
			t.Fatalf("DeleteItems(second rejected) = %+v, want 2007", res)
		}
		wantCalls := []string{filepath.Join(root, "甲夹"), filepath.Join(root, "乙夹")}
		if !slices.Equal(calls, wantCalls) {
			t.Errorf("trash calls = %v, want %v", calls, wantCalls)
		}
		for _, rel := range []string{"甲夹/一.md", "乙夹/二.md"} {
			if _, err := os.Stat(filepath.Join(root, filepath.FromSlash(rel))); err != nil {
				t.Errorf("%s not restored: %v", rel, err)
			}
		}
		assertServiceIndexUnchanged(t, s, pathsBefore, seenBefore)
	})
}

func TestDeleteItemsFolderReportsRestoreConflict(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "工作/甲/一.md", "---\nid: a1\n---\n一\n")
	writeNote(t, root, "工作/乙/二.md", "---\nid: b2\n---\n二\n")
	s := startWith(t, root)
	listed(t, s)
	pathsBefore, seenBefore := snapshotServiceIndex(s)
	first := folderDeleteTargetOf(t, s, "工作/甲")
	second := folderDeleteTargetOf(t, s, "工作/乙")
	trashDir := t.TempDir()
	external := []byte("外部同名占位")
	old := trashItem
	trashItem = func(p string) (string, error) {
		if filepath.Base(p) == "乙" {
			if err := os.WriteFile(filepath.Join(root, "工作", "甲"), external, 0o666); err != nil {
				return "", err
			}
			return "", errors.New("no recycle bin")
		}
		dst := filepath.Join(trashDir, filepath.Base(p))
		if err := os.Rename(p, dst); err != nil {
			return "", err
		}
		return dst, nil
	}
	t.Cleanup(func() { trashItem = old })

	res := s.DeleteItems(DeleteItemsInput{Gen: genOf(s), Items: []DeleteItemTarget{first, second}})
	if res.OK || res.Code != 2008 || res.Op != "DeleteItems" || res.Data != nil {
		t.Fatalf("DeleteItems(restore conflict) = %+v, want 2008", res)
	}
	if res.Detail != "工作/甲" {
		t.Errorf("detail = %q, want 工作/甲", res.Detail)
	}
	if got, err := os.ReadFile(filepath.Join(root, "工作", "甲")); err != nil || string(got) != string(external) {
		t.Errorf("external occupant was overwritten: %q, %v", got, err)
	}
	if got := readFile(t, filepath.Join(trashDir, "甲", "一.md")); !strings.Contains(got, "一") {
		t.Errorf("trashed folder material was lost: %q", got)
	}
	if _, err := os.Stat(filepath.Join(root, "工作", "乙", "二.md")); err != nil {
		t.Errorf("second folder changed: %v", err)
	}
	assertServiceIndexUnchanged(t, s, pathsBefore, seenBefore)
}

func TestDeleteItemsRejectsBadFolderTargets(t *testing.T) {
	root := t.TempDir()
	mkdirIn(t, root, "工作", ".bonbon-notes")
	writeNote(t, root, "工作/一.md", "---\nid: a1\n---\n一\n")
	writeNote(t, root, "单篇.md", "---\nid: b2\n---\n单篇\n")
	s := startWith(t, root)
	gen := genOf(s)
	calls := stubTrash(t, func(string) (string, error) {
		return "", errors.New("unexpected trash call")
	})
	cases := map[string]DeleteItemTarget{
		"missing fingerprint": {Kind: "folder", Path: "工作"},
		"empty path":          {Kind: "folder", Path: "", Fingerprint: "fp"},
		"folder with id":      {Kind: "folder", Path: "工作", Fingerprint: "fp", ID: "x"},
		"folder with mtime":   {Kind: "folder", Path: "工作", Fingerprint: "fp", BaseMTime: 1},
		"unknown kind":        {Kind: "weird", Path: "工作", Fingerprint: "fp"},
		"missing folder":      {Kind: "folder", Path: "没有", Fingerprint: "fp"},
		"file target":         {Kind: "folder", Path: "单篇.md", Fingerprint: "fp"},
		"root itself":         {Kind: "folder", Path: ".", Fingerprint: "fp"},
		"app path":            {Kind: "folder", Path: ".bonbon-notes", Fingerprint: "fp"},
	}
	for name, target := range cases {
		res := s.DeleteItems(DeleteItemsInput{Gen: gen, Items: []DeleteItemTarget{target}})
		if res.OK || res.Code != 1001 || res.Op != "DeleteItems" {
			t.Errorf("%s: DeleteItems = %+v, want 1001", name, res)
		}
	}
	if res := s.DeleteItems(DeleteItemsInput{Gen: gen, Items: []DeleteItemTarget{{
		Kind: "folder", Path: "工作", Fingerprint: "wrong",
	}}}); res.OK || res.Code != 2004 || res.Detail != "工作" {
		t.Errorf("wrong fingerprint = %+v, want 2004 detail 工作", res)
	}
	// 同一文件夹重复提交证据一致归并、不一致按目标失效拒绝。
	target := folderDeleteTargetOf(t, s, "工作")
	dup := target
	dup.Fingerprint = "other"
	if res := s.DeleteItems(DeleteItemsInput{Gen: gen, Items: []DeleteItemTarget{target, dup}}); res.OK || res.Code != 1001 {
		t.Errorf("conflicting duplicate folder = %+v, want 1001", res)
	}
	if len(*calls) != 0 {
		t.Errorf("trash was called with %v", *calls)
	}
	if _, err := os.Stat(filepath.Join(root, "工作", "一.md")); err != nil {
		t.Errorf("folder content is gone: %v", err)
	}
}

func TestDeleteItemsFolderWireShape(t *testing.T) {
	in := DeleteItemsInput{Gen: 3, Items: []DeleteItemTarget{{Kind: "folder", Path: "工作", Fingerprint: "abc"}}}
	b, err := json.Marshal(in, wire)
	if err != nil {
		t.Fatal(err)
	}
	want := `{"gen":3,"items":[{"kind":"folder","path":"工作","fingerprint":"abc"}]}`
	if string(b) != want {
		t.Errorf("input wire = %s, want %s", b, want)
	}
	res := ok(DeleteItemsData{Deleted: []DeletedItem{{Path: "工作", Kind: "folder"}, {ID: "i", Path: "工作/一.md"}}})
	b, err = json.Marshal(res, wire)
	if err != nil {
		t.Fatal(err)
	}
	want = `{"ok":true,"data":{"deleted":[{"id":"","path":"工作","kind":"folder"},{"id":"i","path":"工作/一.md"}]}}`
	if string(b) != want {
		t.Errorf("result wire = %s, want %s", b, want)
	}
}
