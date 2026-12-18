package service

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/egoist/mygo"

	"tangzhi/internal/note"
)

// replaceAfterRead 在读取旧字节之后、返回之前把同一路径换成新文件。
func replaceAfterRead(t *testing.T, replacement string, keepTime time.Time) func(path string, next func(string) ([]byte, error)) ([]byte, error) {
	t.Helper()
	return func(path string, next func(string) ([]byte, error)) ([]byte, error) {
		data, err := next(path)
		if err != nil {
			return nil, err
		}
		if err := os.WriteFile(path, []byte(replacement), 0o666); err != nil {
			return nil, err
		}
		if err := os.Chtimes(path, keepTime, keepTime); err != nil {
			return nil, err
		}
		return data, nil
	}
}

func hookReplaceTarget(t *testing.T, target, replacement string, keepTime time.Time) {
	t.Helper()
	target = filepath.Clean(target)
	withReadHook(t, func(path string, next func(string) ([]byte, error)) ([]byte, error) {
		if filepath.Clean(path) != target {
			return next(path)
		}
		return replaceAfterRead(t, replacement, keepTime)(path, next)
	})
}

func TestLoadNoteRejectsAFileReplacedDuringRead(t *testing.T) {
	oldContent := "---\nid: same\n---\nAAAA\n"
	for name, replacement := range map[string]string{
		"another id":     "---\nid: other\n---\nAAAA\n",
		"same id new":    "---\nid: same\n---\nBBBB\n",
		"same size/time": "---\nid: same\n---\nCCCC\n",
	} {
		t.Run(name, func(t *testing.T) {
			root := t.TempDir()
			writeNote(t, root, "notes/a.md", oldContent)
			path := filepath.Join(root, "notes", "a.md")
			at := time.Date(2024, 1, 2, 3, 4, 5, 0, time.UTC)
			setMTime(t, path, at)
			hookReplaceTarget(t, path, replacement, at)

			_, err := loadNote(root, "notes/a.md", "same")
			if !errors.Is(err, errExternallyChanged) {
				t.Fatalf("loadNote() err = %v, want errExternallyChanged", err)
			}
			if got := readFile(t, path); got != replacement {
				t.Errorf("replacement file changed: %q", got)
			}
		})
	}
}

func replacementForMode(t *testing.T, original, mode string) string {
	t.Helper()
	var replacement string
	switch mode {
	case "another id":
		replacement = strings.Replace(original, "id: 7f3a2c", "id: other1", 1)
	case "same id new content":
		replacement = strings.Replace(original, "旧正文", "同 ID 但更长的替换正文", 1)
	case "same size and time":
		replacement = strings.Replace(original, "旧正文", "新正文", 1)
	default:
		t.Fatalf("unknown replacement mode %q", mode)
	}
	if replacement == original {
		t.Fatalf("replacement mode %q did not change the note", mode)
	}
	return replacement
}

func TestNoteOperationsRejectAFileReplacedDuringRead(t *testing.T) {
	ops := map[string]func(t *testing.T, s *Service, root string, n noteRef){
		"SaveBody": func(t *testing.T, s *Service, root string, n noteRef) {
			res := s.SaveBody(SaveInput{ID: n.id, Path: n.path, Body: "不该写", BaseMTime: n.mtime, Gen: n.gen})
			if res.OK || res.Code != 2004 || res.Op != "SaveBody" {
				t.Errorf("SaveBody() = %+v, want 2004", res)
			}
		},
		"UpdateMeta tags": func(t *testing.T, s *Service, root string, n noteRef) {
			tags := []string{"新标签"}
			res := s.UpdateMeta(MetaInput{ID: n.id, Path: n.path, BaseMTime: n.mtime, Gen: n.gen, Tags: &tags})
			if res.OK || res.Code != 2004 || res.Op != "UpdateMeta" {
				t.Errorf("UpdateMeta(tags) = %+v, want 2004", res)
			}
		},
		"UpdateMeta rename": func(t *testing.T, s *Service, root string, n noteRef) {
			title := "四月"
			res := s.UpdateMeta(MetaInput{ID: n.id, Path: n.path, BaseMTime: n.mtime, Gen: n.gen, Title: &title})
			if res.OK || res.Code != 2004 || res.Op != "UpdateMeta" {
				t.Errorf("UpdateMeta(rename) = %+v, want 2004", res)
			}
			if _, err := os.Stat(filepath.Join(root, "notes", "四月.md")); !errors.Is(err, os.ErrNotExist) {
				t.Errorf("a renamed file was created: %v", err)
			}
		},
		"Duplicate": func(t *testing.T, s *Service, root string, n noteRef) {
			before := noteFiles(t, root)
			res := s.Duplicate(NoteRefInput{ID: n.id, Path: n.path, BaseMTime: n.mtime, Gen: n.gen})
			if res.OK || res.Code != 2004 || res.Op != "Duplicate" {
				t.Errorf("Duplicate() = %+v, want 2004", res)
			}
			if after := noteFiles(t, root); !slices.Equal(before, after) {
				t.Errorf("a refused duplicate wrote files: %v", after)
			}
		},
		"Delete": func(t *testing.T, s *Service, root string, n noteRef) {
			called := stubTrash(t, func(string) (string, error) { return "", errors.New("unexpected") })
			res := s.Delete(NoteRefInput{ID: n.id, Path: n.path, BaseMTime: n.mtime, Gen: n.gen})
			if res.OK || res.Code != 2004 || res.Op != "Delete" {
				t.Errorf("Delete() = %+v, want 2004", res)
			}
			if len(*called) != 0 {
				t.Errorf("trash was called with %v", *called)
			}
		},
		"OpenNoteMenu": func(t *testing.T, s *Service, root string, n noteRef) {
			oldPopup, oldShow := popupNoteMenu, showInFolder
			t.Cleanup(func() { popupNoteMenu, showInFolder = oldPopup, oldShow })
			popups := 0
			popupNoteMenu = func(*mygo.Menu, context.Context, int, int) { popups++ }
			showInFolder = func(string) {}
			res := s.OpenNoteMenu(context.Background(), NoteMenuInput{ID: n.id, Path: n.path, Gen: n.gen})
			if res.OK || res.Code != 2004 || res.Op != "OpenNoteMenu" {
				t.Errorf("OpenNoteMenu() = %+v, want 2004", res)
			}
			if popups != 0 {
				t.Errorf("popup was shown %d times", popups)
			}
		},
	}
	for _, mode := range []string{"another id", "same id new content", "same size and time"} {
		t.Run(mode, func(t *testing.T) {
			for name, call := range ops {
				t.Run(name, func(t *testing.T) {
					s, root, n := setupSave(t)
					target := filepath.Join(root, "notes", "三月.md")
					original := readFile(t, target)
					replacement := replacementForMode(t, original, mode)
					hookReplaceTarget(t, target, replacement, time.UnixMilli(n.MTime))
					call(t, s, root, noteRef{id: n.ID, path: n.Path, mtime: n.MTime, gen: genOf(s)})
					if got := readFile(t, target); got != replacement {
						t.Errorf("replacement file changed: %q", got)
					}
				})
			}
		})
	}
}

type noteRef struct {
	id    string
	path  string
	mtime int64
	gen   uint64
}

func TestListAndWatchRejectAFileReplacedDuringRead(t *testing.T) {
	t.Run("List keeps previous note and replacement file", func(t *testing.T) {
		root := t.TempDir()
		writeNote(t, root, "notes/a.md", "---\nid: same\n---\n旧正文\n")
		s := startWith(t, root)
		old := findNote(t, listed(t, s), "notes/a.md")
		path := filepath.Join(root, "notes", "a.md")
		replacement := "---\nid: same\n---\n替换后正文\n"
		hookReplaceTarget(t, path, replacement, time.UnixMilli(old.MTime))

		notes := listed(t, s)
		if len(notes) != 1 || notes[0].ID != old.ID || notes[0].Body != old.Body {
			t.Errorf("List() = %+v, want the previous valid note kept", notes)
		}
		if got := readFile(t, path); got != replacement {
			t.Errorf("replacement file changed: %q", got)
		}
	})

	t.Run("poll emits nothing when read is replaced", func(t *testing.T) {
		root := t.TempDir()
		writeNote(t, root, "notes/a.md", "---\nid: same\n---\n旧正文\n")
		s := startWith(t, root)
		events := captureWatch(s)
		old := findNote(t, listed(t, s), "notes/a.md")
		path := filepath.Join(root, "notes", "a.md")
		writeNote(t, root, "notes/a.md", "---\nid: same\n---\n外部改了正文\n")
		replacement := "---\nid: same\n---\n读取后被换\n"
		hookReplaceTarget(t, path, replacement, time.UnixMilli(old.MTime))

		s.pollWatch()
		if len(*events) != 0 {
			t.Errorf("events = %+v, want none", *events)
		}
		paths, seen := snapshotServiceIndex(s)
		if !slices.Equal(paths["same"], []string{"notes/a.md"}) || seen["notes/a.md"].Body != old.Body {
			t.Errorf("index changed after failed read: paths=%v seen=%v", paths, seen)
		}
		if got := readFile(t, path); got != replacement {
			t.Errorf("replacement file changed: %q", got)
		}
	})
}

func TestCheckLoadedVerifiesIdentityVersionAndContent(t *testing.T) {
	root := t.TempDir()
	path := filepath.Join(root, "a.md")
	orig := "---\nid: same\n---\nAAAA\n"
	writeNote(t, root, "a.md", orig)
	loaded, err := loadNote(root, "a.md", "same")
	if err != nil {
		t.Fatal(err)
	}
	at := time.UnixMilli(loaded.info.ModTime().UnixMilli())
	if err := os.WriteFile(path, []byte("---\nid: same\n---\nBBBB\n"), 0o666); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(path, at, at); err != nil {
		t.Fatal(err)
	}
	if err := checkLoaded(path, loaded); !errors.Is(err, errExternallyChanged) {
		t.Errorf("checkLoaded() err = %v, want errExternallyChanged for same-size/time rewrite", err)
	}
	if err := os.WriteFile(path, []byte("---\nid: other\n---\nBBBB\n"), 0o666); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(path, at, at); err != nil {
		t.Fatal(err)
	}
	if err := checkLoaded(path, loaded); !errors.Is(err, errExternallyChanged) {
		t.Errorf("checkLoaded() err = %v, want errExternallyChanged for another id", err)
	}
}

func TestUpdateMetaRejectsReplacementBeforeCommit(t *testing.T) {
	t.Run("note replaced", func(t *testing.T) {
		s, root, n := setupSave(t)
		notePath := filepath.Join(root, "notes", "三月.md")
		replacement := "---\nid: 7f3a2c\n---\n\n提交前被换\n"
		oldSync := testSync
		t.Cleanup(func() { testSync = oldSync })
		replaced := false
		testSync = func(step string) {
			if step != "updateMeta:before-commit" || replaced {
				return
			}
			replaced = true
			if err := os.WriteFile(notePath, []byte(replacement), 0o666); err != nil {
				t.Errorf("replace during sync: %v", err)
			}
		}
		title := "四月"
		res := s.UpdateMeta(MetaInput{ID: n.ID, Path: n.Path, BaseMTime: n.MTime, Gen: genOf(s), Title: &title})
		if res.OK || res.Code != 2004 || res.Op != "UpdateMeta" {
			t.Fatalf("UpdateMeta() = %+v, want 2004", res)
		}
		if !replaced {
			t.Fatal("sync point updateMeta:before-commit was not hit")
		}
		if got := readFile(t, notePath); got != replacement {
			t.Errorf("replacement file changed: %q", got)
		}
		if _, err := os.Stat(filepath.Join(root, "notes", "四月.md")); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("renamed file was created after replacement: %v", err)
		}
		if paths := pathsSnapshot(s); !slices.Equal(paths[n.ID], []string{"notes/三月.md"}) {
			t.Errorf("index changed after rejected update: %v", paths)
		}
	})

	t.Run("old cover replaced", func(t *testing.T) {
		s, root, n := setupSave(t)
		coverPath := filepath.Join(root, "covers", "7f3a2c.webp")
		if err := writeBytes(coverPath, coverPNG(t, 4, 4, true), 0o666); err != nil {
			t.Fatal(err)
		}
		replacement := []byte("封面在提交前被换")
		oldSync := testSync
		t.Cleanup(func() { testSync = oldSync })
		replaced := false
		testSync = func(step string) {
			if step != "updateMeta:before-commit" || replaced {
				return
			}
			replaced = true
			if err := os.WriteFile(coverPath, replacement, 0o666); err != nil {
				t.Errorf("replace cover during sync: %v", err)
			}
		}
		res := s.UpdateMeta(MetaInput{ID: n.ID, Path: n.Path, BaseMTime: n.MTime, Gen: genOf(s), Cover: &CoverInput{Data: ""}})
		if res.OK || res.Code != 2004 || res.Op != "UpdateMeta" {
			t.Fatalf("UpdateMeta() = %+v, want 2004", res)
		}
		if !replaced {
			t.Fatal("sync point updateMeta:before-commit was not hit")
		}
		if got, err := os.ReadFile(coverPath); err != nil || !bytes.Equal(got, replacement) {
			t.Errorf("replacement cover changed: %q, %v", got, err)
		}
		if got := readFile(t, filepath.Join(root, "notes", "三月.md")); !strings.Contains(got, "cover: covers/7f3a2c.webp") {
			t.Errorf("note frontmatter changed after rejected update: %q", got)
		}
	})
}

func TestDeleteRejectsCoverReplacedDuringRead(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "notes/三月.md", "---\nid: 7f3a2c\ncover: covers/7f3a2c.png\n---\n正文\n")
	s := startWith(t, root)
	coverPath := filepath.Join(root, "covers", "7f3a2c.png")
	coverBytes := coverPNG(t, 4, 4, true)
	if err := writeBytes(coverPath, coverBytes, 0o666); err != nil {
		t.Fatal(err)
	}
	n := findNote(t, listed(t, s), "notes/三月.md")
	replacement := coverPNG(t, 6, 6, true)
	hookReplaceTarget(t, coverPath, string(replacement), time.UnixMilli(n.MTime))
	called := stubTrash(t, func(string) (string, error) { return "", errors.New("unexpected") })

	res := s.Delete(refOf(s, n))
	if res.OK || res.Code != 2004 || res.Op != "Delete" {
		t.Fatalf("Delete() = %+v, want 2004", res)
	}
	if len(*called) != 0 {
		t.Errorf("trash was called with %v", *called)
	}
	if got, err := os.ReadFile(coverPath); err != nil || !bytes.Equal(got, replacement) {
		t.Errorf("replacement cover changed: %q, %v", got, err)
	}
	if _, err := os.Stat(filepath.Join(root, "notes", "三月.md")); err != nil {
		t.Errorf("note missing after rejected delete: %v", err)
	}
}

func TestDuplicateSkipsCoverReplacedDuringRead(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "notes/三月.md", "---\nid: 7f3a2c\ncover: covers/7f3a2c.png\n---\n正文\n")
	coverPath := filepath.Join(root, "covers", "7f3a2c.png")
	if err := writeBytes(coverPath, coverPNG(t, 4, 4, true), 0o666); err != nil {
		t.Fatal(err)
	}
	s := startWith(t, root)
	n := findNote(t, listed(t, s), "notes/三月.md")
	replacement := coverPNG(t, 6, 6, true)
	hookReplaceTarget(t, coverPath, string(replacement), time.UnixMilli(n.MTime))

	res := s.Duplicate(refOf(s, n))
	if !res.OK {
		t.Fatalf("Duplicate() = %+v, want success without the changing cover", res)
	}
	dup := res.Data.(note.Note)
	if dup.Cover != "" {
		t.Errorf("duplicate cover = %q, want none after rejected cover read", dup.Cover)
	}
	if got, err := os.ReadFile(coverPath); err != nil || !bytes.Equal(got, replacement) {
		t.Errorf("source replacement cover changed: %q, %v", got, err)
	}
}

func TestDeleteRollsCoverBackWhenNoteTrashFailsAndRetries(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "notes/三月.md", "---\nid: 7f3a2c\ncover: covers/7f3a2c.png\n---\n正文\n")
	s := startWith(t, root)
	coverPath := filepath.Join(root, "covers", "7f3a2c.png")
	coverBytes := coverPNG(t, 4, 4, true)
	if err := writeBytes(coverPath, coverBytes, 0o666); err != nil {
		t.Fatal(err)
	}
	n := findNote(t, listed(t, s), "notes/三月.md")
	trashDir := t.TempDir()
	failNote := true
	called := stubTrash(t, func(p string) (string, error) {
		if strings.HasSuffix(p, ".md") && failNote {
			return "", errors.New("md is locked")
		}
		dst := filepath.Join(trashDir, filepath.Base(p))
		if err := os.Rename(p, dst); err != nil {
			return "", err
		}
		return dst, nil
	})

	res := s.Delete(refOf(s, n))
	if res.OK || res.Code != 5002 || res.Op != "Delete" {
		t.Fatalf("Delete() = %+v, want 5002 rollback", res)
	}
	if len(*called) != 2 {
		t.Fatalf("trash received %v, want cover then note", *called)
	}
	if _, err := os.Stat(filepath.Join(root, "notes", "三月.md")); err != nil {
		t.Errorf("note missing after failed delete: %v", err)
	}
	gotCover, err := os.ReadFile(coverPath)
	if err != nil || !bytes.Equal(gotCover, coverBytes) {
		t.Fatalf("cover was not restored: %q, %v", gotCover, err)
	}
	if paths := pathsSnapshot(s); !slices.Equal(paths[n.ID], []string{"notes/三月.md"}) {
		t.Errorf("index lost the note after failed delete: %v", paths)
	}

	failNote = false
	if res := s.Delete(refOf(s, n)); !res.OK {
		t.Fatalf("retry Delete() = %+v, want success", res)
	}
	if _, err := os.Stat(filepath.Join(root, "notes", "三月.md")); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("note still on disk after retry: %v", err)
	}
	if _, err := os.Stat(coverPath); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("cover still on disk after retry: %v", err)
	}
	if paths := pathsSnapshot(s); len(paths) != 0 {
		t.Errorf("index after delete = %v, want empty", paths)
	}
}

func TestDeleteKeepsRecoverableCoverWithoutOverwritingNewFile(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "notes/三月.md", "---\nid: 7f3a2c\ncover: covers/7f3a2c.png\n---\n正文\n")
	s := startWith(t, root)
	coverPath := filepath.Join(root, "covers", "7f3a2c.png")
	coverBytes := coverPNG(t, 4, 4, true)
	if err := writeBytes(coverPath, coverBytes, 0o666); err != nil {
		t.Fatal(err)
	}
	n := findNote(t, listed(t, s), "notes/三月.md")
	recoverable := filepath.Join(t.TempDir(), "recoverable-cover.png")
	trashDir := t.TempDir()
	newUserFile := []byte("新出现的同名文件")
	failedNote := false
	called := stubTrash(t, func(p string) (string, error) {
		if strings.HasSuffix(p, ".md") {
			if !failedNote {
				failedNote = true
				if err := os.WriteFile(coverPath, newUserFile, 0o666); err != nil {
					return "", err
				}
				return "", errors.New("md is locked")
			}
			dst := filepath.Join(trashDir, filepath.Base(p))
			if err := os.Rename(p, dst); err != nil {
				return "", err
			}
			return dst, nil
		}
		if err := os.Rename(p, recoverable); err != nil {
			return "", err
		}
		return recoverable, nil
	})

	res := s.Delete(refOf(s, n))
	if res.OK || res.Code != 2008 || res.Op != "Delete" {
		t.Fatalf("Delete() = %+v, want 2008 partial success", res)
	}
	if len(*called) != 2 {
		t.Fatalf("trash received %v, want cover then note attempt", *called)
	}
	if got, err := os.ReadFile(coverPath); err != nil || !bytes.Equal(got, newUserFile) {
		t.Errorf("new same-name file was overwritten: %q, %v", got, err)
	}
	if got, err := os.ReadFile(recoverable); err != nil || !bytes.Equal(got, coverBytes) {
		t.Errorf("old cover lost from recoverable location: %q, %v", got, err)
	}
	if _, err := os.Stat(filepath.Join(root, "notes", "三月.md")); err != nil {
		t.Errorf("note gone after failed delete: %v", err)
	}
	if paths := pathsSnapshot(s); !slices.Equal(paths[n.ID], []string{"notes/三月.md"}) {
		t.Errorf("index lost note after partial success: %v", paths)
	}

	if err := os.Remove(coverPath); err != nil {
		t.Fatal(err)
	}
	if res := s.Delete(refOf(s, n)); !res.OK {
		t.Fatalf("retry Delete() = %+v, want success", res)
	}
	if _, err := os.Stat(filepath.Join(root, "notes", "三月.md")); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("note still on disk after retry: %v", err)
	}
	if got, err := os.ReadFile(recoverable); err != nil || !bytes.Equal(got, coverBytes) {
		t.Errorf("recoverable cover changed by retry: %q, %v", got, err)
	}
}

func TestDeleteDoesNotSendReplacedNoteToTrashAfterCover(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "notes/三月.md", "---\nid: 7f3a2c\ncover: covers/7f3a2c.png\n---\n旧正文\n")
	s := startWith(t, root)
	coverPath := filepath.Join(root, "covers", "7f3a2c.png")
	coverBytes := coverPNG(t, 4, 4, true)
	if err := writeBytes(coverPath, coverBytes, 0o666); err != nil {
		t.Fatal(err)
	}
	n := findNote(t, listed(t, s), "notes/三月.md")
	trashDir := t.TempDir()
	replacement := "---\nid: 7f3a2c\n---\n封面处理后换的正文\n"
	noteTrashCalls := 0
	stubTrash(t, func(p string) (string, error) {
		if strings.HasSuffix(p, ".md") {
			noteTrashCalls++
			return "", errors.New("unexpected note trash")
		}
		dst := filepath.Join(trashDir, filepath.Base(p))
		if err := os.Rename(p, dst); err != nil {
			return "", err
		}
		if err := os.WriteFile(filepath.Join(root, "notes", "三月.md"), []byte(replacement), 0o666); err != nil {
			return "", err
		}
		return dst, nil
	})

	res := s.Delete(refOf(s, n))
	if res.OK || res.Code != 2004 || res.Op != "Delete" {
		t.Fatalf("Delete() = %+v, want 2004", res)
	}
	if noteTrashCalls != 0 {
		t.Errorf("note trash was called %d times with the replaced file", noteTrashCalls)
	}
	if got := readFile(t, filepath.Join(root, "notes", "三月.md")); got != replacement {
		t.Errorf("replaced note changed: %q", got)
	}
	if got, err := os.ReadFile(coverPath); err != nil || !bytes.Equal(got, coverBytes) {
		t.Errorf("cover was not restored after rejecting replaced note: %q, %v", got, err)
	}
	if paths := pathsSnapshot(s); !slices.Equal(paths[n.ID], []string{"notes/三月.md"}) {
		t.Errorf("index changed after rejected delete: %v", paths)
	}
}
