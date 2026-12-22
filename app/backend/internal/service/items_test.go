package service

import (
	"bytes"
	json "encoding/json/v2"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"tangzhi/internal/library"
	"tangzhi/internal/note"
)

// deleteItemsOf 按当前代际构造一批笔记目标证据，测试里按需增删或改基线。
func deleteItemsOf(s *Service, notes ...note.Note) DeleteItemsInput {
	in := DeleteItemsInput{Gen: genOf(s)}
	for _, n := range notes {
		in.Items = append(in.Items, DeleteItemTarget{ID: n.ID, Path: n.Path, BaseMTime: n.MTime})
	}
	return in
}

func TestDeleteItemsDeletesNotesWithAndWithoutCovers(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "notes/三月.md", "---\nid: 7f3a2c\ncover: covers/7f3a2c.png\n---\n三月正文\n")
	writeNote(t, root, "notes/四月.md", "---\nid: 8a4b5c\n---\n四月正文\n")
	writeNote(t, root, "notes/保留.md", "---\nid: 9b5c6d\n---\n保留正文\n")
	coverPath := filepath.Join(root, "covers", "7f3a2c.png")
	coverData := coverPNG(t, 4, 4, true)
	if err := writeBytes(coverPath, coverData, 0o666); err != nil {
		t.Fatal(err)
	}
	s := startWith(t, root)
	list := listed(t, s)
	march := findNote(t, list, "notes/三月.md")
	april := findNote(t, list, "notes/四月.md")
	keep := findNote(t, list, "notes/保留.md")
	events := captureWatch(s)
	trashCalls := stubTrash(t, moveTrash(t))

	res := s.DeleteItems(deleteItemsOf(s, march, april))
	if !res.OK || res.Op != "" {
		t.Fatalf("DeleteItems() = %+v, want ok", res)
	}
	data, isData := res.Data.(DeleteItemsData)
	if !isData || len(data.Deleted) != 2 {
		t.Fatalf("data = %T %+v, want 2 deleted items", res.Data, res.Data)
	}
	wantDeleted := []DeletedItem{{ID: march.ID, Path: "notes/三月.md"}, {ID: april.ID, Path: "notes/四月.md"}}
	if !slices.Equal(data.Deleted, wantDeleted) {
		t.Errorf("deleted = %v, want %v", data.Deleted, wantDeleted)
	}
	b, err := json.Marshal(res, wire)
	if err != nil {
		t.Fatal(err)
	}
	wantWire := `{"ok":true,"data":{"deleted":[{"id":"` + march.ID + `","path":"notes/三月.md"},{"id":"` + april.ID + `","path":"notes/四月.md"}]}}`
	if string(b) != wantWire {
		t.Errorf("wire = %s, want %s", b, wantWire)
	}
	wantTrash := []string{coverPath, filepath.Join(root, "notes", "三月.md"), filepath.Join(root, "notes", "四月.md")}
	if !slices.Equal(*trashCalls, wantTrash) {
		t.Errorf("trash received %v, want %v", *trashCalls, wantTrash)
	}
	for _, p := range wantTrash {
		if _, err := os.Stat(p); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("%s still exists after DeleteItems: %v", p, err)
		}
	}
	if got := readFile(t, filepath.Join(root, "notes", "保留.md")); !strings.Contains(got, "保留正文") {
		t.Errorf("survivor changed: %q", got)
	}
	paths, seen := snapshotServiceIndex(s)
	if !slices.Equal(paths[keep.ID], []string{"notes/保留.md"}) || len(paths) != 1 || len(seen) != 1 {
		t.Errorf("index after delete: paths=%v seen=%v", paths, seen)
	}
	if got := listPaths(listed(t, s)); !slices.Equal(got, []string{"notes/保留.md"}) {
		t.Errorf("List paths = %v, want only the survivor", got)
	}
	if saved := s.SaveBody(saveOf(s, march, "x")); saved.OK || saved.Code != 1001 {
		t.Errorf("SaveBody(deleted) = %+v, want 1001", saved)
	}
	// 自己的删除不能在下一次轮询里被当成外部删除。
	s.pollWatch()
	if len(*events) != 0 {
		t.Errorf("own delete produced external events: %+v", *events)
	}
}

func TestDeleteItemsRollsBackWhenTrashRejected(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "notes/甲.md", "---\nid: a1\ncover: covers/a1.png\n---\n甲正文\n")
	writeNote(t, root, "notes/乙.md", "---\nid: b2\n---\n乙正文\n")
	writeNote(t, root, "notes/丙.md", "---\nid: c3\n---\n丙正文\n")
	coverPath := filepath.Join(root, "covers", "a1.png")
	if err := writeBytes(coverPath, coverPNG(t, 4, 4, true), 0o666); err != nil {
		t.Fatal(err)
	}
	s := startWith(t, root)
	list := listed(t, s)
	a := findNote(t, list, "notes/甲.md")
	b := findNote(t, list, "notes/乙.md")
	c := findNote(t, list, "notes/丙.md")
	events := captureWatch(s)
	pathsBefore, seenBefore := snapshotServiceIndex(s)
	files := []string{coverPath, filepath.Join(root, "notes", "甲.md"), filepath.Join(root, "notes", "乙.md"), filepath.Join(root, "notes", "丙.md")}
	before := make(map[string][]byte, len(files))
	for _, p := range files {
		data, err := os.ReadFile(p)
		if err != nil {
			t.Fatal(err)
		}
		before[p] = data
	}
	trashDir := t.TempDir()
	trashCalls := stubTrash(t, func(p string) (string, error) {
		if filepath.Base(p) == "乙.md" {
			return "", errors.New("no recycle bin")
		}
		dst := filepath.Join(trashDir, filepath.Base(p))
		if err := os.Rename(p, dst); err != nil {
			return "", err
		}
		return dst, nil
	})

	res := s.DeleteItems(deleteItemsOf(s, a, b, c))
	if res.OK || res.Code != 2007 || res.Op != "DeleteItems" || res.Data != nil || res.Detail != "" {
		t.Fatalf("DeleteItems() = %+v, want 2007 with no data or detail", res)
	}
	wantCalls := []string{coverPath, filepath.Join(root, "notes", "甲.md"), filepath.Join(root, "notes", "乙.md")}
	if !slices.Equal(*trashCalls, wantCalls) {
		t.Errorf("trash received %v, want %v", *trashCalls, wantCalls)
	}
	for p, want := range before {
		got, err := os.ReadFile(p)
		if err != nil || !bytes.Equal(got, want) {
			t.Errorf("%s = %q, %v; want the original bytes", p, got, err)
		}
	}
	assertServiceIndexUnchanged(t, s, pathsBefore, seenBefore)
	s.pollWatch()
	if len(*events) != 0 {
		t.Errorf("rolled-back delete produced external events: %+v", *events)
	}

	t.Run("first trash rejected returns the trash failure", func(t *testing.T) {
		root := t.TempDir()
		writeNote(t, root, "notes/甲.md", "---\nid: a1\n---\n甲正文\n")
		s := startWith(t, root)
		n := findNote(t, listed(t, s), "notes/甲.md")
		calls := stubTrash(t, func(string) (string, error) { return "", errors.New("no recycle bin") })
		res := s.DeleteItems(deleteItemsOf(s, n))
		if res.OK || res.Code != 5002 || res.Op != "DeleteItems" {
			t.Fatalf("DeleteItems() = %+v, want 5002 when nothing was trashed", res)
		}
		if len(*calls) != 1 {
			t.Errorf("trash received %v, want one attempt", *calls)
		}
		if _, err := os.Stat(filepath.Join(root, "notes", "甲.md")); err != nil {
			t.Errorf("note missing after rejected trash: %v", err)
		}
	})
}

func TestDeleteItemsReportsRestoreConflictWithoutOverwritingExternalFile(t *testing.T) {
	t.Run("note path occupied", func(t *testing.T) {
		root := t.TempDir()
		writeNote(t, root, "notes/甲.md", "---\nid: a1\ncover: covers/a1.png\n---\n甲正文\n")
		writeNote(t, root, "notes/乙.md", "---\nid: b2\n---\n乙正文\n")
		coverPath := filepath.Join(root, "covers", "a1.png")
		coverData := coverPNG(t, 4, 4, true)
		if err := writeBytes(coverPath, coverData, 0o666); err != nil {
			t.Fatal(err)
		}
		s := startWith(t, root)
		list := listed(t, s)
		a := findNote(t, list, "notes/甲.md")
		b := findNote(t, list, "notes/乙.md")
		pathsBefore, seenBefore := snapshotServiceIndex(s)
		noteAPath := filepath.Join(root, "notes", "甲.md")
		external := []byte("外部新建的同名正文")
		trashDir := t.TempDir()
		trashCalls := stubTrash(t, func(p string) (string, error) {
			if filepath.Base(p) == "乙.md" {
				return "", errors.New("no recycle bin")
			}
			dst := filepath.Join(trashDir, filepath.Base(p))
			if err := os.Rename(p, dst); err != nil {
				return "", err
			}
			if p == noteAPath {
				if err := os.WriteFile(p, external, 0o666); err != nil {
					return "", err
				}
			}
			return dst, nil
		})

		res := s.DeleteItems(deleteItemsOf(s, a, b))
		if res.OK || res.Code != 2008 || res.Op != "DeleteItems" || res.Data != nil {
			t.Fatalf("DeleteItems() = %+v, want 2008 with no data", res)
		}
		if res.Detail != "notes/甲.md" {
			t.Errorf("detail = %q, want only the unrestored note path", res.Detail)
		}
		if got, err := os.ReadFile(noteAPath); err != nil || !bytes.Equal(got, external) {
			t.Errorf("external same-name note was overwritten: %q, %v", got, err)
		}
		if got, err := os.ReadFile(coverPath); err != nil || !bytes.Equal(got, coverData) {
			t.Errorf("cover was not restored: %q, %v", got, err)
		}
		if got, err := os.ReadFile(filepath.Join(trashDir, "甲.md")); err != nil || !strings.Contains(string(got), "甲正文") {
			t.Errorf("trashed note lost its recoverable copy: %q, %v", got, err)
		}
		if _, err := os.Stat(filepath.Join(root, "notes", "乙.md")); err != nil {
			t.Errorf("untouched note is missing: %v", err)
		}
		assertServiceIndexUnchanged(t, s, pathsBefore, seenBefore)
		if len(*trashCalls) != 3 {
			t.Errorf("trash received %v, want cover, note and the rejected note", *trashCalls)
		}
	})

	t.Run("cover path occupied", func(t *testing.T) {
		root := t.TempDir()
		writeNote(t, root, "notes/甲.md", "---\nid: a1\ncover: covers/a1.png\n---\n甲正文\n")
		coverPath := filepath.Join(root, "covers", "a1.png")
		coverData := coverPNG(t, 4, 4, true)
		if err := writeBytes(coverPath, coverData, 0o666); err != nil {
			t.Fatal(err)
		}
		s := startWith(t, root)
		n := findNote(t, listed(t, s), "notes/甲.md")
		pathsBefore, seenBefore := snapshotServiceIndex(s)
		external := []byte("外部新建的同名封面")
		trashDir := t.TempDir()
		stubTrash(t, func(p string) (string, error) {
			if strings.HasSuffix(p, ".md") {
				return "", errors.New("md is locked")
			}
			dst := filepath.Join(trashDir, filepath.Base(p))
			if err := os.Rename(p, dst); err != nil {
				return "", err
			}
			if p == coverPath {
				if err := os.WriteFile(p, external, 0o666); err != nil {
					return "", err
				}
			}
			return dst, nil
		})

		res := s.DeleteItems(deleteItemsOf(s, n))
		if res.OK || res.Code != 2008 || res.Op != "DeleteItems" || res.Data != nil {
			t.Fatalf("DeleteItems() = %+v, want 2008", res)
		}
		if res.Detail != "covers/a1.png" {
			t.Errorf("detail = %q, want the unrestored cover path", res.Detail)
		}
		if got, err := os.ReadFile(coverPath); err != nil || !bytes.Equal(got, external) {
			t.Errorf("external same-name cover was overwritten: %q, %v", got, err)
		}
		if got, err := os.ReadFile(filepath.Join(trashDir, "a1.png")); err != nil || !bytes.Equal(got, coverData) {
			t.Errorf("trashed cover lost its recoverable copy: %q, %v", got, err)
		}
		if got := readFile(t, filepath.Join(root, "notes", "甲.md")); !strings.Contains(got, "甲正文") {
			t.Errorf("note changed after failed cover restore: %q", got)
		}
		assertServiceIndexUnchanged(t, s, pathsBefore, seenBefore)
	})

	t.Run("note and cover both occupied", func(t *testing.T) {
		root := t.TempDir()
		writeNote(t, root, "notes/甲.md", "---\nid: a1\ncover: covers/a1.png\n---\n甲正文\n")
		writeNote(t, root, "notes/乙.md", "---\nid: b2\n---\n乙正文\n")
		coverPath := filepath.Join(root, "covers", "a1.png")
		coverData := coverPNG(t, 4, 4, true)
		if err := writeBytes(coverPath, coverData, 0o666); err != nil {
			t.Fatal(err)
		}
		s := startWith(t, root)
		list := listed(t, s)
		a := findNote(t, list, "notes/甲.md")
		b := findNote(t, list, "notes/乙.md")
		notePath := filepath.Join(root, "notes", "甲.md")
		noteData, err := os.ReadFile(notePath)
		if err != nil {
			t.Fatal(err)
		}
		pathsBefore, seenBefore := snapshotServiceIndex(s)
		externalNote := []byte("外部新建的同名正文")
		externalCover := []byte("外部新建的同名封面")
		trashDir := t.TempDir()
		stubTrash(t, func(p string) (string, error) {
			if filepath.Base(p) == "乙.md" {
				return "", errors.New("no recycle bin")
			}
			dst := filepath.Join(trashDir, filepath.Base(p))
			if err := os.Rename(p, dst); err != nil {
				return "", err
			}
			switch p {
			case notePath:
				if err := os.WriteFile(p, externalNote, 0o666); err != nil {
					return "", err
				}
			case coverPath:
				if err := os.WriteFile(p, externalCover, 0o666); err != nil {
					return "", err
				}
			}
			return dst, nil
		})

		res := s.DeleteItems(deleteItemsOf(s, a, b))
		if res.OK || res.Code != 2008 || res.Op != "DeleteItems" || res.Data != nil {
			t.Fatalf("DeleteItems() = %+v, want 2008", res)
		}
		wantDetail := "notes/甲.md\ncovers/a1.png"
		if res.Detail != wantDetail {
			t.Errorf("detail = %q, want %q (reverse rollback order, one path per line)", res.Detail, wantDetail)
		}
		if got, err := os.ReadFile(notePath); err != nil || !bytes.Equal(got, externalNote) {
			t.Errorf("external same-name note was overwritten: %q, %v", got, err)
		}
		if got, err := os.ReadFile(coverPath); err != nil || !bytes.Equal(got, externalCover) {
			t.Errorf("external same-name cover was overwritten: %q, %v", got, err)
		}
		if got, err := os.ReadFile(filepath.Join(trashDir, "甲.md")); err != nil || !bytes.Equal(got, noteData) {
			t.Errorf("trashed note lost its recoverable copy: %q, %v", got, err)
		}
		if got, err := os.ReadFile(filepath.Join(trashDir, "a1.png")); err != nil || !bytes.Equal(got, coverData) {
			t.Errorf("trashed cover lost its recoverable copy: %q, %v", got, err)
		}
		if got := readFile(t, filepath.Join(root, "notes", "乙.md")); !strings.Contains(got, "乙正文") {
			t.Errorf("untouched note changed: %q", got)
		}
		assertServiceIndexUnchanged(t, s, pathsBefore, seenBefore)
	})

	t.Run("trash path unverifiable and restore fails", func(t *testing.T) {
		root := t.TempDir()
		writeNote(t, root, "notes/甲.md", "---\nid: a1\ncover: covers/a1.png\n---\n甲正文\n")
		coverPath := filepath.Join(root, "covers", "a1.png")
		coverData := coverPNG(t, 4, 4, true)
		if err := writeBytes(coverPath, coverData, 0o666); err != nil {
			t.Fatal(err)
		}
		s := startWith(t, root)
		n := findNote(t, listed(t, s), "notes/甲.md")
		pathsBefore, seenBefore := snapshotServiceIndex(s)
		external := []byte("外部新建的同名封面")
		trashDir := t.TempDir()
		actualTrash := filepath.Join(trashDir, "a1.png")
		missing := filepath.Join(trashDir, "missing.png")
		calls := stubTrash(t, func(p string) (string, error) {
			if err := os.Rename(p, actualTrash); err != nil {
				return "", err
			}
			if err := os.WriteFile(p, external, 0o666); err != nil {
				return "", err
			}
			// 回收替身声称成功，但返回的回收位置不存在：复核不清且放回也失败。
			return missing, nil
		})

		res := s.DeleteItems(deleteItemsOf(s, n))
		if res.OK || res.Code != 2008 || res.Op != "DeleteItems" || res.Data != nil {
			t.Fatalf("DeleteItems() = %+v, want 2008", res)
		}
		if res.Detail != "covers/a1.png" {
			t.Errorf("detail = %q, want the unverifiable cover path", res.Detail)
		}
		if len(*calls) != 1 {
			t.Errorf("trash received %v, want only the cover", *calls)
		}
		if got, err := os.ReadFile(coverPath); err != nil || !bytes.Equal(got, external) {
			t.Errorf("external same-name cover was overwritten: %q, %v", got, err)
		}
		if got, err := os.ReadFile(actualTrash); err != nil || !bytes.Equal(got, coverData) {
			t.Errorf("recoverable cover copy was lost: %q, %v", got, err)
		}
		if got := readFile(t, filepath.Join(root, "notes", "甲.md")); !strings.Contains(got, "甲正文") {
			t.Errorf("note changed after unverifiable trash: %q", got)
		}
		assertServiceIndexUnchanged(t, s, pathsBefore, seenBefore)
	})
}

func TestDeleteItemsRejectsChangedOrUnreadableNotesBeforeTouchingDisk(t *testing.T) {
	t.Run("version mismatch", func(t *testing.T) {
		root := t.TempDir()
		writeNote(t, root, "notes/甲.md", "---\nid: a1\ncover: covers/a1.png\n---\n甲正文\n")
		writeNote(t, root, "notes/乙.md", "---\nid: b2\n---\n乙正文\n")
		writeNote(t, root, "notes/丙.md", "---\nid: c3\n---\n丙正文\n")
		coverPath := filepath.Join(root, "covers", "a1.png")
		coverData := coverPNG(t, 4, 4, true)
		if err := writeBytes(coverPath, coverData, 0o666); err != nil {
			t.Fatal(err)
		}
		s := startWith(t, root)
		list := listed(t, s)
		a := findNote(t, list, "notes/甲.md")
		b := findNote(t, list, "notes/乙.md")
		c := findNote(t, list, "notes/丙.md")
		pathsBefore, seenBefore := snapshotServiceIndex(s)
		writeNote(t, root, "notes/乙.md", "---\nid: b2\n---\n乙被外部改了\n")
		calls := stubTrash(t, func(string) (string, error) {
			return "", errors.New("unexpected trash call")
		})

		res := s.DeleteItems(deleteItemsOf(s, a, b, c))
		if res.OK || res.Code != 2004 || res.Op != "DeleteItems" {
			t.Fatalf("DeleteItems() = %+v, want 2004", res)
		}
		if len(*calls) != 0 {
			t.Errorf("trash was called with %v", *calls)
		}
		if got := readFile(t, filepath.Join(root, "notes", "甲.md")); !strings.Contains(got, "甲正文") {
			t.Errorf("first note changed: %q", got)
		}
		if got := readFile(t, filepath.Join(root, "notes", "乙.md")); !strings.Contains(got, "乙被外部改了") {
			t.Errorf("external change was overwritten: %q", got)
		}
		if got := readFile(t, filepath.Join(root, "notes", "丙.md")); !strings.Contains(got, "丙正文") {
			t.Errorf("last note changed: %q", got)
		}
		if got, err := os.ReadFile(coverPath); err != nil || !bytes.Equal(got, coverData) {
			t.Errorf("cover changed: %q, %v", got, err)
		}
		assertServiceIndexUnchanged(t, s, pathsBefore, seenBefore)
	})

	t.Run("identity mismatch", func(t *testing.T) {
		root := t.TempDir()
		writeNote(t, root, "notes/甲.md", "---\nid: a1\n---\n甲正文\n")
		writeNote(t, root, "notes/乙.md", "---\nid: b2\n---\n乙正文\n")
		s := startWith(t, root)
		list := listed(t, s)
		a := findNote(t, list, "notes/甲.md")
		b := findNote(t, list, "notes/乙.md")
		writeNote(t, root, "notes/乙.md", "---\nid: other\n---\n乙换成另一篇\n")
		calls := stubTrash(t, func(string) (string, error) {
			return "", errors.New("unexpected trash call")
		})

		res := s.DeleteItems(deleteItemsOf(s, a, b))
		if res.OK || res.Code != 2004 || res.Op != "DeleteItems" {
			t.Fatalf("DeleteItems() = %+v, want 2004", res)
		}
		if len(*calls) != 0 {
			t.Errorf("trash was called with %v", *calls)
		}
		for _, rel := range []string{"notes/甲.md", "notes/乙.md"} {
			if _, err := os.Stat(filepath.Join(root, filepath.FromSlash(rel))); err != nil {
				t.Errorf("%s is gone: %v", rel, err)
			}
		}
	})

	t.Run("unreadable note", func(t *testing.T) {
		root := t.TempDir()
		writeNote(t, root, "notes/甲.md", "---\nid: a1\n---\n甲正文\n")
		writeNote(t, root, "notes/乙.md", "---\nid: b2\n---\n乙正文\n")
		s := startWith(t, root)
		list := listed(t, s)
		a := findNote(t, list, "notes/甲.md")
		b := findNote(t, list, "notes/乙.md")
		calls := stubTrash(t, func(string) (string, error) {
			return "", errors.New("unexpected trash call")
		})
		unlock := lockFileExclusive(t, filepath.Join(root, "notes", "乙.md"))

		res := s.DeleteItems(deleteItemsOf(s, a, b))
		unlock()
		if res.OK || res.Code != 2003 || res.Op != "DeleteItems" {
			t.Fatalf("DeleteItems() = %+v, want 2003", res)
		}
		if len(*calls) != 0 {
			t.Errorf("trash was called with %v", *calls)
		}
		for _, rel := range []string{"notes/甲.md", "notes/乙.md"} {
			if _, err := os.Stat(filepath.Join(root, filepath.FromSlash(rel))); err != nil {
				t.Errorf("%s is gone: %v", rel, err)
			}
		}
	})

	t.Run("missing note", func(t *testing.T) {
		root := t.TempDir()
		writeNote(t, root, "notes/甲.md", "---\nid: a1\n---\n甲正文\n")
		writeNote(t, root, "notes/乙.md", "---\nid: b2\n---\n乙正文\n")
		s := startWith(t, root)
		list := listed(t, s)
		a := findNote(t, list, "notes/甲.md")
		b := findNote(t, list, "notes/乙.md")
		if err := os.Remove(filepath.Join(root, "notes", "乙.md")); err != nil {
			t.Fatal(err)
		}
		calls := stubTrash(t, func(string) (string, error) {
			return "", errors.New("unexpected trash call")
		})

		res := s.DeleteItems(deleteItemsOf(s, a, b))
		if res.OK || res.Code != 1001 || res.Op != "DeleteItems" {
			t.Fatalf("DeleteItems() = %+v, want 1001", res)
		}
		if len(*calls) != 0 {
			t.Errorf("trash was called with %v", *calls)
		}
		if _, err := os.Stat(filepath.Join(root, "notes", "甲.md")); err != nil {
			t.Errorf("other note is gone: %v", err)
		}
	})
}

func TestDeleteItemsRejectsMissingRootAndStaleGeneration(t *testing.T) {
	t.Run("no root", func(t *testing.T) {
		s := New(t.TempDir())
		calls := stubTrash(t, func(string) (string, error) {
			return "", errors.New("unexpected trash call")
		})
		res := s.DeleteItems(DeleteItemsInput{Gen: 1, Items: []DeleteItemTarget{{ID: "x", Path: "x.md", BaseMTime: 1}}})
		if res.OK || res.Code != 1001 || res.Op != "DeleteItems" || len(*calls) != 0 {
			t.Fatalf("DeleteItems() without root = %+v, trash %v; want 1001 and no call", res, *calls)
		}
		empty := s.DeleteItems(DeleteItemsInput{Gen: 1})
		if empty.OK || empty.Code != 1001 || empty.Op != "DeleteItems" {
			t.Fatalf("DeleteItems(empty) without root = %+v, want 1001", empty)
		}
	})

	t.Run("missing or mismatched gen", func(t *testing.T) {
		root := t.TempDir()
		writeNote(t, root, "notes/甲.md", "---\nid: a1\n---\n甲正文\n")
		s := startWith(t, root)
		n := findNote(t, listed(t, s), "notes/甲.md")
		calls := stubTrash(t, func(string) (string, error) {
			return "", errors.New("unexpected trash call")
		})
		gen := genOf(s)
		for _, stale := range []uint64{0, gen + 1} {
			res := s.DeleteItems(DeleteItemsInput{Gen: stale, Items: []DeleteItemTarget{{ID: n.ID, Path: n.Path, BaseMTime: n.MTime}}})
			if res.OK || res.Code != 1001 || res.Op != "DeleteItems" {
				t.Fatalf("DeleteItems(gen=%d) = %+v, want 1001", stale, res)
			}
		}
		if len(*calls) != 0 {
			t.Errorf("trash was called with %v", *calls)
		}
		if _, err := os.Stat(filepath.Join(root, "notes", "甲.md")); err != nil {
			t.Errorf("note is gone: %v", err)
		}
	})

	t.Run("old gen after root switch", func(t *testing.T) {
		rootA, rootB := t.TempDir(), t.TempDir()
		writeNote(t, rootA, "notes/甲.md", "---\nid: a1\n---\nA 正文\n")
		writeNote(t, rootB, "notes/甲.md", "---\nid: a1\n---\nB 正文\n")
		s := startWith(t, rootA)
		n := findNote(t, listed(t, s), "notes/甲.md")
		old := deleteItemsOf(s, n)
		calls := stubTrash(t, func(string) (string, error) {
			return "", errors.New("unexpected trash call")
		})
		s.setRoot(rootB)
		res := s.DeleteItems(old)
		if res.OK || res.Code != 1001 || res.Op != "DeleteItems" {
			t.Fatalf("DeleteItems(old gen) = %+v, want 1001", res)
		}
		if len(*calls) != 0 {
			t.Errorf("trash was called with %v", *calls)
		}
		for _, root := range []string{rootA, rootB} {
			if _, err := os.Stat(filepath.Join(root, "notes", "甲.md")); err != nil {
				t.Errorf("note under %s is gone: %v", root, err)
			}
		}
	})

	t.Run("waiting request stale after root switch", func(t *testing.T) {
		rootA, rootB := t.TempDir(), t.TempDir()
		writeNote(t, rootA, "notes/甲.md", "---\nid: a1\n---\nA 正文\n")
		writeNote(t, rootB, "notes/甲.md", "---\nid: a1\n---\nB 正文\n")
		s := startWith(t, rootA)
		n := findNote(t, listed(t, s), "notes/甲.md")
		in := deleteItemsOf(s, n)
		calls := stubTrash(t, func(string) (string, error) {
			return "", errors.New("unexpected trash call")
		})
		res := whileCaptured(t, s, "DeleteItems:captured", func() Result {
			return s.DeleteItems(in)
		}, func() {
			s.setRoot(rootB)
		})
		if res.OK || res.Code != 1001 || res.Op != "DeleteItems" {
			t.Fatalf("DeleteItems(waiting) = %+v, want 1001", res)
		}
		if len(*calls) != 0 {
			t.Errorf("trash was called with %v", *calls)
		}
		if _, err := os.Stat(filepath.Join(rootA, "notes", "甲.md")); err != nil {
			t.Errorf("old library note is gone: %v", err)
		}
	})
}

func TestDeleteItemsRejectsBadTargets(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "a.md", "---\nid: dup\n---\na\n")
	writeNote(t, root, "b.md", "---\nid: dup\n---\nb\n")
	s := startWith(t, root)
	list := listed(t, s)
	a := findNote(t, list, "a.md")
	pathsBefore, seenBefore := snapshotServiceIndex(s)
	calls := stubTrash(t, func(string) (string, error) {
		return "", errors.New("unexpected trash call")
	})
	gen := genOf(s)

	cases := map[string]DeleteItemsInput{
		"unknown id":               {Gen: gen, Items: []DeleteItemTarget{{ID: "没有这篇", Path: "a.md", BaseMTime: a.MTime}}},
		"path not indexed":         {Gen: gen, Items: []DeleteItemTarget{{ID: a.ID, Path: "missing.md", BaseMTime: a.MTime}}},
		"path owned by another id": {Gen: gen, Items: []DeleteItemTarget{{ID: "other", Path: "a.md", BaseMTime: a.MTime}}},
		"missing base mtime":       {Gen: gen, Items: []DeleteItemTarget{{ID: a.ID, Path: "a.md", BaseMTime: 0}}},
	}
	for name, in := range cases {
		res := s.DeleteItems(in)
		if res.OK || res.Code != 1001 || res.Op != "DeleteItems" {
			t.Errorf("%s: DeleteItems() = %+v, want 1001", name, res)
		}
	}
	if len(*calls) != 0 {
		t.Errorf("trash was called with %v", *calls)
	}
	for _, rel := range []string{"a.md", "b.md"} {
		if _, err := os.Stat(filepath.Join(root, rel)); err != nil {
			t.Errorf("%s is gone: %v", rel, err)
		}
	}
	assertServiceIndexUnchanged(t, s, pathsBefore, seenBefore)
}

func TestDeleteItemsHandlesEmptyAndDuplicateTargets(t *testing.T) {
	t.Run("empty list", func(t *testing.T) {
		root := t.TempDir()
		writeNote(t, root, "notes/甲.md", "---\nid: a1\n---\n甲正文\n")
		s := startWith(t, root)
		listed(t, s)
		pathsBefore, seenBefore := snapshotServiceIndex(s)
		calls := stubTrash(t, func(string) (string, error) {
			return "", errors.New("unexpected trash call")
		})
		for _, items := range [][]DeleteItemTarget{nil, {}} {
			res := s.DeleteItems(DeleteItemsInput{Gen: genOf(s), Items: items})
			if !res.OK || res.Op != "" {
				t.Fatalf("DeleteItems(empty) = %+v, want ok", res)
			}
			data, isData := res.Data.(DeleteItemsData)
			if !isData || data.Deleted == nil || len(data.Deleted) != 0 {
				t.Fatalf("data = %T %+v, want empty non-nil deleted list", res.Data, res.Data)
			}
			b, err := json.Marshal(res, wire)
			if err != nil {
				t.Fatal(err)
			}
			if string(b) != `{"ok":true,"data":{"deleted":[]}}` {
				t.Errorf("wire = %s, want empty deleted list", b)
			}
		}
		if len(*calls) != 0 {
			t.Errorf("trash was called with %v", *calls)
		}
		assertServiceIndexUnchanged(t, s, pathsBefore, seenBefore)
		if _, err := os.Stat(filepath.Join(root, "notes", "甲.md")); err != nil {
			t.Errorf("note is gone: %v", err)
		}
	})

	t.Run("same id and path merged", func(t *testing.T) {
		root := t.TempDir()
		writeNote(t, root, "notes/甲.md", "---\nid: a1\ncover: covers/a1.png\n---\n甲正文\n")
		writeNote(t, root, "notes/乙.md", "---\nid: b2\n---\n乙正文\n")
		coverPath := filepath.Join(root, "covers", "a1.png")
		if err := writeBytes(coverPath, coverPNG(t, 4, 4, true), 0o666); err != nil {
			t.Fatal(err)
		}
		s := startWith(t, root)
		list := listed(t, s)
		a := findNote(t, list, "notes/甲.md")
		b := findNote(t, list, "notes/乙.md")
		calls := stubTrash(t, moveTrash(t))

		in := deleteItemsOf(s, a)
		in.Items = append(in.Items, DeleteItemTarget{ID: a.ID, Path: a.Path, BaseMTime: a.MTime})
		in.Items = append(in.Items, DeleteItemTarget{ID: b.ID, Path: b.Path, BaseMTime: b.MTime})
		res := s.DeleteItems(in)
		if !res.OK {
			t.Fatalf("DeleteItems() = %+v, want ok", res)
		}
		data := res.Data.(DeleteItemsData)
		want := []DeletedItem{{ID: a.ID, Path: "notes/甲.md"}, {ID: b.ID, Path: "notes/乙.md"}}
		if !slices.Equal(data.Deleted, want) {
			t.Errorf("deleted = %v, want %v", data.Deleted, want)
		}
		wantCalls := []string{coverPath, filepath.Join(root, "notes", "甲.md"), filepath.Join(root, "notes", "乙.md")}
		if !slices.Equal(*calls, wantCalls) {
			t.Errorf("trash received %v, want each target once: %v", *calls, wantCalls)
		}
		paths, seen := snapshotServiceIndex(s)
		if len(paths) != 0 || len(seen) != 0 {
			t.Errorf("index after delete: paths=%v seen=%v, want empty", paths, seen)
		}
	})

	t.Run("same id and path conflicting evidence", func(t *testing.T) {
		root := t.TempDir()
		writeNote(t, root, "notes/甲.md", "---\nid: a1\n---\n甲正文\n")
		s := startWith(t, root)
		n := findNote(t, listed(t, s), "notes/甲.md")
		pathsBefore, seenBefore := snapshotServiceIndex(s)
		calls := stubTrash(t, func(string) (string, error) {
			return "", errors.New("unexpected trash call")
		})
		in := deleteItemsOf(s, n)
		in.Items = append(in.Items, DeleteItemTarget{ID: n.ID, Path: n.Path, BaseMTime: n.MTime - 1})
		res := s.DeleteItems(in)
		if res.OK || res.Code != 1001 || res.Op != "DeleteItems" {
			t.Fatalf("DeleteItems() = %+v, want 1001 for conflicting duplicate evidence", res)
		}
		if len(*calls) != 0 {
			t.Errorf("trash was called with %v", *calls)
		}
		if _, err := os.Stat(filepath.Join(root, "notes", "甲.md")); err != nil {
			t.Errorf("note is gone: %v", err)
		}
		assertServiceIndexUnchanged(t, s, pathsBefore, seenBefore)
	})

	t.Run("same id different paths stay distinct", func(t *testing.T) {
		root := t.TempDir()
		writeNote(t, root, "notes/甲.md", "---\nid: dup\n---\n甲\n")
		writeNote(t, root, "notes/乙.md", "---\nid: dup\n---\n乙\n")
		s := startWith(t, root)
		list := listed(t, s)
		a := findNote(t, list, "notes/甲.md")
		b := findNote(t, list, "notes/乙.md")
		calls := stubTrash(t, moveTrash(t))

		res := s.DeleteItems(deleteItemsOf(s, a, b))
		if !res.OK {
			t.Fatalf("DeleteItems() = %+v, want ok", res)
		}
		data := res.Data.(DeleteItemsData)
		want := []DeletedItem{{ID: "dup", Path: "notes/甲.md"}, {ID: "dup", Path: "notes/乙.md"}}
		if !slices.Equal(data.Deleted, want) {
			t.Errorf("deleted = %v, want %v", data.Deleted, want)
		}
		wantCalls := []string{filepath.Join(root, "notes", "甲.md"), filepath.Join(root, "notes", "乙.md")}
		if !slices.Equal(*calls, wantCalls) {
			t.Errorf("trash received %v, want both distinct paths %v", *calls, wantCalls)
		}
		paths, seen := snapshotServiceIndex(s)
		if len(paths) != 0 || len(seen) != 0 {
			t.Errorf("index after delete: paths=%v seen=%v, want empty", paths, seen)
		}
	})
}

func TestDeleteItemsSharedCoverProtection(t *testing.T) {
	t.Run("unselected reference keeps cover", func(t *testing.T) {
		s, root, _, coverFull, coverData, a, b := setupSharedCoverNotes(t)
		calls := stubTrash(t, moveTrash(t))
		aFull := filepath.Join(root, "notes", "a.md")
		bFull := filepath.Join(root, "notes", "b.md")

		res := s.DeleteItems(deleteItemsOf(s, a))
		if !res.OK {
			t.Fatalf("DeleteItems(a) = %+v", res)
		}
		if len(*calls) != 1 || (*calls)[0] != aFull {
			t.Fatalf("trash after DeleteItems(a) = %v, want only %s", *calls, aFull)
		}
		if got, err := os.ReadFile(coverFull); err != nil || !bytes.Equal(got, coverData) {
			t.Fatalf("shared cover after DeleteItems(a) = %q, %v; want untouched", got, err)
		}
		if got := readFile(t, bFull); !strings.Contains(got, "B 正文") {
			t.Errorf("survivor content changed: %q", got)
		}
		paths, seen := snapshotServiceIndex(s)
		if !slices.Equal(paths["shared"], []string{"notes/b.md"}) || len(seen) != 1 || seen["notes/b.md"].Cover == "" {
			t.Errorf("index after DeleteItems(a): paths=%v seen=%v, want only b with shared cover", paths, seen)
		}

		*calls = nil
		res = s.DeleteItems(deleteItemsOf(s, b))
		if !res.OK {
			t.Fatalf("DeleteItems(b) = %+v", res)
		}
		if len(*calls) != 2 || (*calls)[0] != coverFull || (*calls)[1] != bFull {
			t.Errorf("trash after last DeleteItems = %v, want shared cover then b.md", *calls)
		}
		for _, p := range []string{coverFull, bFull} {
			if _, err := os.Stat(p); !errors.Is(err, os.ErrNotExist) {
				t.Errorf("%s still exists after last delete: %v", p, err)
			}
		}
	})

	t.Run("batch deletes shared cover once", func(t *testing.T) {
		s, root, _, coverFull, _, a, b := setupSharedCoverNotes(t)
		events := captureWatch(s)
		calls := stubTrash(t, moveTrash(t))
		aFull := filepath.Join(root, "notes", "a.md")
		bFull := filepath.Join(root, "notes", "b.md")

		res := s.DeleteItems(deleteItemsOf(s, a, b))
		if !res.OK {
			t.Fatalf("DeleteItems(a, b) = %+v", res)
		}
		wantCalls := []string{coverFull, aFull, bFull}
		if !slices.Equal(*calls, wantCalls) {
			t.Errorf("trash received %v, want shared cover once then both notes %v", *calls, wantCalls)
		}
		for _, p := range []string{coverFull, aFull, bFull} {
			if _, err := os.Stat(p); !errors.Is(err, os.ErrNotExist) {
				t.Errorf("%s still exists after DeleteItems: %v", p, err)
			}
		}
		paths, seen := snapshotServiceIndex(s)
		if len(paths) != 0 || len(seen) != 0 {
			t.Errorf("index after DeleteItems: paths=%v seen=%v, want empty", paths, seen)
		}
		s.pollWatch()
		if len(*events) != 0 {
			t.Errorf("own delete produced external events: %+v", *events)
		}
	})

	t.Run("rollback restores shared cover once", func(t *testing.T) {
		s, root, _, coverFull, coverData, a, b := setupSharedCoverNotes(t)
		aFull := filepath.Join(root, "notes", "a.md")
		bFull := filepath.Join(root, "notes", "b.md")
		aBefore := readFile(t, aFull)
		bBefore := readFile(t, bFull)
		pathsBefore, seenBefore := snapshotServiceIndex(s)
		trashDir := t.TempDir()
		calls := stubTrash(t, func(p string) (string, error) {
			if filepath.Base(p) == "b.md" {
				return "", errors.New("no recycle bin")
			}
			dst := filepath.Join(trashDir, filepath.Base(p))
			if err := os.Rename(p, dst); err != nil {
				return "", err
			}
			return dst, nil
		})

		res := s.DeleteItems(deleteItemsOf(s, a, b))
		if res.OK || res.Code != 2007 || res.Op != "DeleteItems" {
			t.Fatalf("DeleteItems() = %+v, want 2007", res)
		}
		wantCalls := []string{coverFull, aFull, bFull}
		if !slices.Equal(*calls, wantCalls) {
			t.Errorf("trash received %v, want %v", *calls, wantCalls)
		}
		if got, err := os.ReadFile(coverFull); err != nil || !bytes.Equal(got, coverData) {
			t.Errorf("shared cover was not restored: %q, %v", got, err)
		}
		if got := readFile(t, aFull); got != aBefore {
			t.Errorf("a.md after rollback = %q, want original", got)
		}
		if got := readFile(t, bFull); got != bBefore {
			t.Errorf("b.md after rollback = %q, want original", got)
		}
		assertServiceIndexUnchanged(t, s, pathsBefore, seenBefore)
	})
}

func TestDeleteItemsLeavesExternalAndDirectoryCoversAlone(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "notes/甲.md", "---\nid: a1\ncover: media/2026/pic.png\n---\n甲正文\n")
	writeNote(t, root, "notes/乙.md", "---\nid: 7f3a2c\ncover: covers/7f3a2c.png\n---\n乙正文\n")
	writeNote(t, root, "notes/丙.md", "---\nid: c3\ncover: covers/c3.png\n---\n丙正文\n")
	external := filepath.Join(root, "media", "2026", "pic.png")
	if err := writeBytes(external, coverPNG(t, 4, 4, true), 0o666); err != nil {
		t.Fatal(err)
	}
	dirCover := filepath.Join(root, "covers", "7f3a2c.png")
	if err := os.MkdirAll(dirCover, 0o755); err != nil {
		t.Fatal(err)
	}
	s := startWith(t, root)
	list := listed(t, s)
	a := findNote(t, list, "notes/甲.md")
	b := findNote(t, list, "notes/乙.md")
	c := findNote(t, list, "notes/丙.md")
	calls := stubTrash(t, moveTrash(t))

	res := s.DeleteItems(deleteItemsOf(s, a, b, c))
	if !res.OK {
		t.Fatalf("DeleteItems() = %+v, want ok", res)
	}
	wantCalls := []string{
		filepath.Join(root, "notes", "甲.md"),
		filepath.Join(root, "notes", "乙.md"),
		filepath.Join(root, "notes", "丙.md"),
	}
	if !slices.Equal(*calls, wantCalls) {
		t.Errorf("trash received %v, want only the notes %v", *calls, wantCalls)
	}
	if _, err := os.Stat(external); err != nil {
		t.Errorf("external cover was moved: %v", err)
	}
	if info, err := os.Stat(dirCover); err != nil || !info.IsDir() {
		t.Errorf("directory cover was moved: %v, %v", info, err)
	}
}

func TestDeleteItemsRollsBackWhenTrashedObjectDoesNotMatch(t *testing.T) {
	t.Run("cover replaced before trash", func(t *testing.T) {
		root := t.TempDir()
		writeNote(t, root, "notes/甲.md", "---\nid: a1\ncover: covers/a1.png\n---\n甲正文\n")
		coverPath := filepath.Join(root, "covers", "a1.png")
		if err := writeBytes(coverPath, coverPNG(t, 4, 4, true), 0o666); err != nil {
			t.Fatal(err)
		}
		s := startWith(t, root)
		n := findNote(t, listed(t, s), "notes/甲.md")
		pathsBefore, seenBefore := snapshotServiceIndex(s)
		replacement := coverPNG(t, 6, 6, true)
		info, err := os.Stat(coverPath)
		if err != nil {
			t.Fatal(err)
		}
		calls := stubTrash(t, moveTrash(t))
		fired := installSync(t, "DeleteItems:before-trash-cover", func() {
			replaceFileAt(t, coverPath, string(replacement), info.ModTime())
		})

		res := s.DeleteItems(deleteItemsOf(s, n))
		if res.OK || res.Code != 2007 || res.Op != "DeleteItems" {
			t.Fatalf("DeleteItems() = %+v, want 2007", res)
		}
		if !*fired {
			t.Fatal("sync point DeleteItems:before-trash-cover was not hit")
		}
		if len(*calls) != 1 || (*calls)[0] != coverPath {
			t.Errorf("trash received %v, want only the cover", *calls)
		}
		if got, err := os.ReadFile(coverPath); err != nil || !bytes.Equal(got, replacement) {
			t.Errorf("replacement cover was not restored: %q, %v", got, err)
		}
		if got := readFile(t, filepath.Join(root, "notes", "甲.md")); !strings.Contains(got, "甲正文") {
			t.Errorf("note changed after rejected delete: %q", got)
		}
		assertServiceIndexUnchanged(t, s, pathsBefore, seenBefore)
	})

	t.Run("note replaced before trash", func(t *testing.T) {
		root := t.TempDir()
		writeNote(t, root, "notes/甲.md", "---\nid: 7f3a2c\ncover: covers/7f3a2c.png\n---\n\n旧正文\n")
		coverPath := filepath.Join(root, "covers", "7f3a2c.png")
		coverData := coverPNG(t, 4, 4, true)
		if err := writeBytes(coverPath, coverData, 0o666); err != nil {
			t.Fatal(err)
		}
		s := startWith(t, root)
		n := findNote(t, listed(t, s), "notes/甲.md")
		notePath := filepath.Join(root, "notes", "甲.md")
		original := readFile(t, notePath)
		replacement := replacementForMode(t, original, "same size and time")
		pathsBefore, seenBefore := snapshotServiceIndex(s)
		calls := stubTrash(t, moveTrash(t))
		fired := installSync(t, "DeleteItems:before-trash-note", func() {
			replaceFileAt(t, notePath, replacement, time.UnixMilli(n.MTime))
		})

		res := s.DeleteItems(deleteItemsOf(s, n))
		if res.OK || res.Code != 2007 || res.Op != "DeleteItems" {
			t.Fatalf("DeleteItems() = %+v, want 2007", res)
		}
		if !*fired {
			t.Fatal("sync point DeleteItems:before-trash-note was not hit")
		}
		if len(*calls) != 2 || (*calls)[0] != coverPath || (*calls)[1] != notePath {
			t.Errorf("trash received %v, want cover then note", *calls)
		}
		if got := readFile(t, notePath); got != replacement {
			t.Errorf("replacement note was not restored: %q", got)
		}
		if got, err := os.ReadFile(coverPath); err != nil || !bytes.Equal(got, coverData) {
			t.Errorf("cover was not restored: %q, %v", got, err)
		}
		assertServiceIndexUnchanged(t, s, pathsBefore, seenBefore)
	})
}

func TestDeleteItemsWireShape(t *testing.T) {
	in := DeleteItemsInput{Gen: 3, Items: []DeleteItemTarget{{ID: "i", Path: "p.md", BaseMTime: 7}}}
	b, err := json.Marshal(in, wire)
	if err != nil {
		t.Fatal(err)
	}
	want := `{"gen":3,"items":[{"id":"i","path":"p.md","baseMtime":7}]}`
	if string(b) != want {
		t.Errorf("input wire = %s, want %s", b, want)
	}
	res := ok(DeleteItemsData{Deleted: []DeletedItem{{ID: "i", Path: "p.md"}}})
	b, err = json.Marshal(res, wire)
	if err != nil {
		t.Fatal(err)
	}
	want = `{"ok":true,"data":{"deleted":[{"id":"i","path":"p.md"}]}}`
	if string(b) != want {
		t.Errorf("result wire = %s, want %s", b, want)
	}
}

func TestCreateInWritesNoteInTargetFolder(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "工作/保持.md", "---\nid: keep\n---\n保留\n")
	mkdirIn(t, root, "工作/会议", "学习")
	s := startWith(t, root)
	title := "周一例会"
	tagsIn := []string{" 工作 ", "工作", "会议"}
	body := "第一行\n"

	res := s.CreateIn(CreateInInput{Dir: "工作/会议", Title: &title, Tags: &tagsIn, Body: &body, Gen: genOf(s)})
	if !res.OK || res.Op != "" {
		t.Fatalf("CreateIn() = %+v, want ok", res)
	}
	n, isNote := res.Data.(note.Note)
	if !isNote {
		t.Fatalf("data = %T, want note.Note", res.Data)
	}
	if n.ID == "" || n.Title != title || n.Path != "工作/会议/周一例会.md" {
		t.Errorf("note = %+v, want a fresh id in 工作/会议/周一例会.md", n)
	}
	if n.Body != body || n.Cover != "" {
		t.Errorf("body/cover = %q/%q, want body and no cover", n.Body, n.Cover)
	}
	if !slices.Equal(n.Tags, []string{"工作", "会议"}) {
		t.Errorf("tags = %v, want cleaned [工作 会议]", n.Tags)
	}
	if !n.Created.Equal(savedAt) || !n.Updated.Equal(savedAt) {
		t.Errorf("created/updated = %v/%v, want %v", n.Created, n.Updated, savedAt)
	}
	full := filepath.Join(root, "工作", "会议", "周一例会.md")
	info, err := os.Stat(full)
	if err != nil {
		t.Fatal(err)
	}
	if n.MTime != info.ModTime().UnixMilli() {
		t.Errorf("returned mtime = %d, on disk %d", n.MTime, info.ModTime().UnixMilli())
	}
	disk := note.Parse(n.Path, []byte(readFile(t, full)), info.ModTime())
	if disk.ID != n.ID || disk.Body != body || !slices.Equal(disk.Tags, n.Tags) {
		t.Errorf("on disk = %+v", disk)
	}
	// 不先 List：返回的 mtime 就应能保存，索引已登记在新目录路径上。
	saved := s.SaveBody(saveOf(s, n, "改了\n"))
	if !saved.OK || saved.Data.(note.Note).Path != n.Path {
		t.Fatalf("SaveBody() after CreateIn() = %+v", saved)
	}
	wantPaths := []string{"工作/会议/周一例会.md", "工作/保持.md"}
	if got := listPaths(listed(t, s)); !slices.Equal(got, wantPaths) {
		t.Errorf("List paths = %v, want %v", got, wantPaths)
	}

	// 空串与 "." 表示库根，与 Create 落在根目录一致。
	for _, tc := range []struct{ dir, title string }{
		{"", "根目录笔记"},
		{".", "另一个根笔记"},
	} {
		rootTitle := tc.title
		res := s.CreateIn(CreateInInput{Dir: tc.dir, Title: &rootTitle, Gen: genOf(s)})
		if !res.OK {
			t.Fatalf("CreateIn(dir=%q) = %+v, want ok", tc.dir, res)
		}
		if got := res.Data.(note.Note).Path; got != tc.title+".md" {
			t.Errorf("CreateIn(dir=%q) path = %q, want root path", tc.dir, got)
		}
	}
}

func TestCreateInAddsNumberWhenNameTakenInFolder(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "工作/周一.md", "---\nid: existing\n---\n已存在\n")
	writeNote(t, root, "工作/周一 (2).md", "---\nid: existing2\n---\n已存在 2\n")
	writeNote(t, root, "工作/APRIL.md", "---\nid: april\n---\n四月\n")
	mkdirIn(t, root, "工作/相册.md")
	s := startWith(t, root)

	for _, tc := range []struct {
		title, want string
	}{
		{"周一", "工作/周一 (3).md"},
		{"april", "工作/april (2).md"},
		{"相册", "工作/相册 (2).md"},
	} {
		title := tc.title
		res := s.CreateIn(CreateInInput{Dir: "工作", Title: &title, Gen: genOf(s)})
		if !res.OK {
			t.Fatalf("CreateIn(%q) = %+v", tc.title, res)
		}
		got := res.Data.(note.Note)
		if got.Path != tc.want || got.Title != note.Title(tc.want) {
			t.Errorf("CreateIn(%q) path = %q title = %q, want %q", tc.title, got.Path, got.Title, tc.want)
		}
	}
	if got := readFile(t, filepath.Join(root, "工作", "周一.md")); got != "---\nid: existing\n---\n已存在\n" {
		t.Errorf("existing note changed: %q", got)
	}

	t.Run("external same name before place", func(t *testing.T) {
		root := t.TempDir()
		mkdirIn(t, root, "工作")
		s := startWith(t, root)
		oldSync := testSync
		t.Cleanup(func() { testSync = oldSync })
		once := false
		testSync = func(step string) {
			if step == "writeNew:before-place:CreatedIn" && !once {
				once = true
				writeNote(t, root, "工作/待办.md", "外部同名\n")
			}
		}
		title := "待办"
		res := s.CreateIn(CreateInInput{Dir: "工作", Title: &title, Gen: genOf(s)})
		if !res.OK {
			t.Fatalf("CreateIn() = %+v, want ok", res)
		}
		if got := res.Data.(note.Note).Path; got != "工作/待办 (2).md" {
			t.Errorf("path = %q, want 工作/待办 (2).md", got)
		}
		if got := readFile(t, filepath.Join(root, "工作", "待办.md")); got != "外部同名\n" {
			t.Errorf("external same-name file changed: %q", got)
		}
	})
}

func TestCreateInWithCoverCommitsTogether(t *testing.T) {
	t.Run("writes note and cover", func(t *testing.T) {
		root := t.TempDir()
		mkdirIn(t, root, "工作")
		s := startWith(t, root)
		title := "带封面"
		coverData := coverPNG(t, 8, 8, true)

		res := s.CreateIn(CreateInInput{
			Dir:   "工作",
			Title: &title,
			Cover: &CoverInput{Data: b64(coverData)},
			Gen:   genOf(s),
		})
		if !res.OK {
			t.Fatalf("CreateIn() = %+v, want ok", res)
		}
		n := res.Data.(note.Note)
		if n.Path != "工作/带封面.md" || n.Cover == "" {
			t.Fatalf("note = %+v, want path in 工作 with a cover", n)
		}
		if _, err := os.Stat(filepath.Join(root, filepath.FromSlash(n.Cover))); err != nil {
			t.Errorf("cover missing: %v", err)
		}
		if info, err := os.Stat(filepath.Join(root, "工作", "带封面.md")); err != nil || info.IsDir() {
			t.Errorf("note file missing: %v, %v", info, err)
		}
		assertDirsEmpty(t, root, library.StagedDir, library.JournalDir)
	})

	t.Run("external same name retries and leaves one cover", func(t *testing.T) {
		root := t.TempDir()
		mkdirIn(t, root, "工作")
		s := startWith(t, root)
		oldSync := testSync
		t.Cleanup(func() { testSync = oldSync })
		once := false
		testSync = func(step string) {
			if step == "writeNew:before-place:CreatedIn" && !once {
				once = true
				writeNote(t, root, "工作/带封面.md", "外部同名\n")
			}
		}
		title := "带封面"
		res := s.CreateIn(CreateInInput{
			Dir:   "工作",
			Title: &title,
			Cover: &CoverInput{Data: b64(coverPNG(t, 8, 8, true))},
			Gen:   genOf(s),
		})
		if !res.OK {
			t.Fatalf("CreateIn() = %+v, want ok", res)
		}
		got := res.Data.(note.Note)
		if got.Path != "工作/带封面 (2).md" || got.Cover == "" {
			t.Fatalf("got = %+v, want renamed note with cover", got)
		}
		if readFile(t, filepath.Join(root, "工作", "带封面.md")) != "外部同名\n" {
			t.Error("external file changed")
		}
		if ents, _ := os.ReadDir(filepath.Join(root, filepath.FromSlash(library.CoversDir))); len(ents) != 1 {
			t.Errorf("covers files = %v, want only the final cover", ents)
		}
		assertDirsEmpty(t, root, library.StagedDir, library.JournalDir)
	})

	t.Run("cover failure writes nothing", func(t *testing.T) {
		root := t.TempDir()
		mkdirIn(t, root, "工作")
		s := startWith(t, root)
		pathsBefore, seenBefore := snapshotServiceIndex(s)
		if err := os.WriteFile(filepath.Join(root, filepath.FromSlash(library.CoversDir)), []byte("占位"), 0o666); err != nil {
			t.Fatal(err)
		}
		before := noteFiles(t, root)
		title := "写不进封面"
		res := s.CreateIn(CreateInInput{
			Dir:   "工作",
			Title: &title,
			Cover: &CoverInput{Data: b64(coverPNG(t, 8, 8, true))},
			Gen:   genOf(s),
		})
		if res.OK || res.Code != 2002 || res.Op != "CreateIn" {
			t.Fatalf("CreateIn() = %+v, want 2002 from CreateIn", res)
		}
		if after := noteFiles(t, root); !slices.Equal(before, after) {
			t.Errorf("failed create with cover wrote notes: %v", after)
		}
		if _, err := os.Stat(filepath.Join(root, "工作", "写不进封面.md")); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("note was written despite cover failure: %v", err)
		}
		assertServiceIndexUnchanged(t, s, pathsBefore, seenBefore)
		assertDirsEmpty(t, root, library.StagedDir, library.JournalDir)
	})
}

func TestCreateInRejectsBadTargetDirWithoutWriting(t *testing.T) {
	t.Run("missing, file, outside root or app dirs", func(t *testing.T) {
		base := t.TempDir()
		root := filepath.Join(base, "工作区")
		if err := os.MkdirAll(root, 0o755); err != nil {
			t.Fatal(err)
		}
		writeNote(t, root, "文件", "占位")
		mkdirIn(t, root, "工作", "covers", "archive/media")
		outside := filepath.Join(base, "外部")
		mkdirIn(t, base, "外部")
		s := startWith(t, root)
		beforeFiles := noteFiles(t, root)
		pathsBefore, seenBefore := snapshotServiceIndex(s)
		link := filepath.Join(root, "入口")
		hasLink := exec.Command("cmd", "/c", "mklink", "/J", link, filepath.Join(root, library.AppDir)).Run() == nil
		if hasLink {
			t.Cleanup(func() { _ = os.Remove(link) })
		}
		title := "新笔记"

		cases := map[string]string{
			"missing dir":   "没有/目录",
			"dir is file":   "文件",
			"traversal":     "../外部",
			"backslash":     `..\外部`,
			"absolute":      outside,
			"app dir":       library.AppDir,
			"app subdir":    library.CoversDir,
			"legacy covers": "covers",
			"legacy media":  "media",
			"legacy staged": ".staged",
			"uppercase app": strings.ToUpper(library.AppDir),
			"alias to app":  "入口",
			"alias app sub": "入口/covers",
		}
		for name, dir := range cases {
			if strings.HasPrefix(dir, "入口") && !hasLink {
				continue
			}
			res := s.CreateIn(CreateInInput{Dir: dir, Title: &title, Gen: genOf(s)})
			if res.OK || res.Code != 1001 || res.Op != "CreateIn" {
				t.Errorf("%s: CreateIn(dir=%q) = %+v, want 1001", name, dir, res)
			}
		}
		if after := noteFiles(t, root); !slices.Equal(beforeFiles, after) {
			t.Errorf("rejected target dirs wrote notes: %v", after)
		}
		if _, err := os.Stat(filepath.Join(outside, "新笔记.md")); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("CreateIn wrote outside the root: %v", err)
		}
		assertServiceIndexUnchanged(t, s, pathsBefore, seenBefore)
		assertDirsEmpty(t, root, library.StagedDir, library.JournalDir)
	})

	t.Run("invalid fields match Create", func(t *testing.T) {
		root := t.TempDir()
		mkdirIn(t, root, "工作")
		s := startWith(t, root)
		before := noteFiles(t, root)
		pathsBefore, seenBefore := snapshotServiceIndex(s)
		blanks := "   "
		good := "有效标题"
		long := strings.Repeat("字", note.MaxTitleLen+1)
		longTag := []string{strings.Repeat("标", 25)}
		controlTag := []string{"日\n记"}

		cases := []struct {
			name   string
			in     CreateInInput
			code   int
			detail string
		}{
			{"no title", CreateInInput{Dir: "工作"}, 1002, ""},
			{"blank title", CreateInInput{Dir: "工作", Title: &blanks}, 1002, ""},
			{"too long", CreateInInput{Dir: "工作", Title: &long}, 1003, "80"},
			{"long tag", CreateInInput{Dir: "工作", Title: &good, Tags: &longTag}, 1004, "24"},
			{"control tag", CreateInInput{Dir: "工作", Title: &good, Tags: &controlTag}, 1004, ""},
			{"bad cover", CreateInInput{Dir: "工作", Title: &good, Cover: &CoverInput{Data: "不是图片"}}, 3003, ""},
		}
		for _, tc := range cases {
			in := tc.in
			in.Gen = genOf(s)
			res := s.CreateIn(in)
			if res.OK || res.Code != tc.code || res.Op != "CreateIn" || res.Detail != tc.detail {
				t.Errorf("%s: CreateIn() = %+v, want %d with detail %q", tc.name, res, tc.code, tc.detail)
			}
		}
		if after := noteFiles(t, root); !slices.Equal(before, after) {
			t.Errorf("invalid creates wrote notes: %v", after)
		}
		assertServiceIndexUnchanged(t, s, pathsBefore, seenBefore)
	})

	t.Run("no root, generations, waiting request and root replaced", func(t *testing.T) {
		title := "新笔记"
		noRoot := New(t.TempDir())
		res := noRoot.CreateIn(CreateInInput{Dir: "", Title: &title, Gen: 1})
		if res.OK || res.Code != 1001 || res.Op != "CreateIn" {
			t.Fatalf("CreateIn() without root = %+v, want 1001", res)
		}

		rootA, rootB := t.TempDir(), t.TempDir()
		mkdirIn(t, rootA, "工作")
		mkdirIn(t, rootB, "工作")
		s := startWith(t, rootA)
		gen := genOf(s)
		for _, stale := range []uint64{0, gen + 1} {
			res := s.CreateIn(CreateInInput{Dir: "工作", Title: &title, Gen: stale})
			if res.OK || res.Code != 1001 || res.Op != "CreateIn" {
				t.Fatalf("CreateIn(gen=%d) = %+v, want 1001", stale, res)
			}
		}
		old := CreateInInput{Dir: "工作", Title: &title, Gen: gen}
		s.setRoot(rootB)
		res = s.CreateIn(old)
		if res.OK || res.Code != 1001 || res.Op != "CreateIn" {
			t.Fatalf("CreateIn(old gen) = %+v, want 1001", res)
		}
		if got := noteFiles(t, rootA); len(got) != 0 {
			t.Errorf("old library got a note: %v", got)
		}

		s2 := startWith(t, rootA)
		in := CreateInInput{Dir: "工作", Title: &title, Gen: genOf(s2)}
		res = whileCaptured(t, s2, "CreateIn:captured", func() Result {
			return s2.CreateIn(in)
		}, func() { s2.setRoot(rootB) })
		if res.OK || res.Code != 1001 || res.Op != "CreateIn" {
			t.Fatalf("CreateIn(waiting) = %+v, want 1001", res)
		}
		if got := noteFiles(t, rootA); len(got) != 0 {
			t.Errorf("stale waiting request wrote a note: %v", got)
		}

		rootC := t.TempDir()
		s3 := startWith(t, rootC)
		if err := os.RemoveAll(rootC); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(rootC, []byte("not a dir"), 0o666); err != nil {
			t.Fatal(err)
		}
		res = s3.CreateIn(CreateInInput{Dir: "", Title: &title, Gen: genOf(s3)})
		if res.OK || res.Code != 2003 || res.Op != "CreateIn" {
			t.Fatalf("CreateIn(root is file) = %+v, want 2003", res)
		}
	})
}

func TestCreateInWireShape(t *testing.T) {
	title, tags, body := "会议", []string{"工作"}, "正文"
	in := CreateInInput{
		Dir:   "工作/会议",
		Title: &title,
		Tags:  &tags,
		Cover: &CoverInput{Data: "abc"},
		Body:  &body,
		Gen:   3,
	}
	b, err := json.Marshal(in, wire)
	if err != nil {
		t.Fatal(err)
	}
	want := `{"dir":"工作/会议","title":"会议","tags":["工作"],"cover":{"data":"abc"},"body":"正文","gen":3}`
	if string(b) != want {
		t.Errorf("input wire = %s, want %s", b, want)
	}
}
