package service

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/egoist/mygo"

	"tangzhi/internal/boot"
	"tangzhi/internal/errs"
	"tangzhi/internal/note"
	"tangzhi/internal/txn"
)

func installSync(t *testing.T, step string, fn func()) *bool {
	t.Helper()
	old := testSync
	t.Cleanup(func() { testSync = old })
	fired := new(bool)
	testSync = func(now string) {
		if now != step || *fired {
			return
		}
		*fired = true
		fn()
	}
	return fired
}

func setupSaveWithCover(t *testing.T) (*Service, string, note.Note, string, []byte) {
	t.Helper()
	s, root, n := setupSave(t)
	coverPath := filepath.Join(root, "covers", "7f3a2c.webp")
	coverData := coverPNG(t, 4, 4, true)
	if err := writeBytes(coverPath, coverData, 0o666); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(coverPath, time.UnixMilli(n.MTime), time.UnixMilli(n.MTime)); err != nil {
		t.Fatal(err)
	}
	return s, root, n, coverPath, coverData
}

func replaceFileAt(t *testing.T, path, content string, keepTime time.Time) {
	t.Helper()
	if err := os.WriteFile(path, []byte(content), 0o666); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(path, keepTime, keepTime); err != nil {
		t.Fatal(err)
	}
}

func TestDeleteSyncCoverReplacedRestoresAndRetries(t *testing.T) {
	s, root, n, coverPath, _ := setupSaveWithCover(t)
	replacement := coverPNG(t, 6, 6, true)
	info, err := os.Stat(coverPath)
	if err != nil {
		t.Fatal(err)
	}
	trashCalls := stubTrash(t, moveTrash(t))
	fired := installSync(t, "Delete:before-trash-cover", func() {
		replaceFileAt(t, coverPath, string(replacement), info.ModTime())
	})

	res := s.Delete(refOf(s, n))
	if res.OK || res.Code != 2004 || res.Op != "Delete" {
		t.Fatalf("Delete() = %+v, want 2004", res)
	}
	if !*fired {
		t.Fatal("sync point Delete:before-trash-cover was not hit")
	}
	if len(*trashCalls) != 1 || (*trashCalls)[0] != coverPath {
		t.Errorf("trash received %v, want only the cover %s", *trashCalls, coverPath)
	}
	if got, err := os.ReadFile(coverPath); err != nil || !bytes.Equal(got, replacement) {
		t.Errorf("replacement cover was not restored: %q, %v", got, err)
	}
	notePath := filepath.Join(root, "notes", "三月.md")
	if got := readFile(t, notePath); !strings.Contains(got, "旧正文") {
		t.Errorf("note changed after rejected delete: %q", got)
	}
	paths, _ := snapshotServiceIndex(s)
	if !slices.Equal(paths[n.ID], []string{"notes/三月.md"}) {
		t.Errorf("index changed after rejected delete: %v", paths)
	}

	if res := s.Delete(refOf(s, n)); !res.OK {
		t.Fatalf("retry Delete() = %+v, want success", res)
	}
	paths, _ = snapshotServiceIndex(s)
	if len(paths) != 0 {
		t.Errorf("index after retry delete = %v, want empty", paths)
	}
	for _, p := range []string{notePath, coverPath} {
		if _, err := os.Stat(p); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("%s still exists after retry: %v", p, err)
		}
	}
}

func TestDeleteSyncNoteReplacedRestoresAndRetries(t *testing.T) {
	for _, mode := range []string{"another id", "same id new content", "same size and time"} {
		t.Run(mode, func(t *testing.T) {
			s, root, n, coverPath, coverData := setupSaveWithCover(t)
			notePath := filepath.Join(root, "notes", "三月.md")
			original := readFile(t, notePath)
			replacement := replacementForMode(t, original, mode)
			trashCalls := stubTrash(t, moveTrash(t))
			fired := installSync(t, "Delete:before-trash-note", func() {
				replaceFileAt(t, notePath, replacement, time.UnixMilli(n.MTime))
			})

			res := s.Delete(refOf(s, n))
			if res.OK || res.Code != 2004 || res.Op != "Delete" {
				t.Fatalf("Delete() = %+v, want 2004", res)
			}
			if !*fired {
				t.Fatal("sync point Delete:before-trash-note was not hit")
			}
			if len(*trashCalls) != 2 || (*trashCalls)[0] != coverPath || (*trashCalls)[1] != notePath {
				t.Errorf("trash received %v, want cover %s then note %s", *trashCalls, coverPath, notePath)
			}
			if got := readFile(t, notePath); got != replacement {
				t.Errorf("replacement note was not restored: %q", got)
			}
			if got, err := os.ReadFile(coverPath); err != nil || !bytes.Equal(got, coverData) {
				t.Errorf("cover was not restored: %q, %v", got, err)
			}
			paths, _ := snapshotServiceIndex(s)
			if !slices.Equal(paths[n.ID], []string{"notes/三月.md"}) {
				t.Errorf("index changed after rejected delete: %v", paths)
			}

			if mode == "another id" {
				notes := listed(t, s)
				got := findNote(t, notes, "notes/三月.md")
				if got.ID == n.ID {
					t.Fatal("replacement id was not picked up by List")
				}
				if res := s.Delete(refOf(s, got)); !res.OK {
					t.Fatalf("retry Delete(replacement) = %+v, want success", res)
				}
				if _, err := os.Stat(notePath); !errors.Is(err, os.ErrNotExist) {
					t.Errorf("note still on disk after retry: %v", err)
				}
				return
			}
			if res := s.Delete(refOf(s, n)); !res.OK {
				t.Fatalf("retry Delete() = %+v, want success", res)
			}
			paths, _ = snapshotServiceIndex(s)
			if len(paths) != 0 {
				t.Errorf("index after retry = %v, want empty", paths)
			}
			if _, err := os.Stat(notePath); !errors.Is(err, os.ErrNotExist) {
				t.Errorf("note still on disk after retry: %v", err)
			}
			if _, err := os.Stat(coverPath); !errors.Is(err, os.ErrNotExist) {
				t.Errorf("cover still on disk after retry: %v", err)
			}
		})
	}
}

func TestDeleteSyncReplacementRestoreConflictKeepsNewFile(t *testing.T) {
	t.Run("cover conflict", func(t *testing.T) {
		s, root, n, coverPath, _ := setupSaveWithCover(t)
		replacement := coverPNG(t, 6, 6, true)
		info, err := os.Stat(coverPath)
		if err != nil {
			t.Fatal(err)
		}
		newUserFile := []byte("新出现的同名封面文件")
		trashDir := t.TempDir()
		moved := ""
		stubTrash(t, func(p string) (string, error) {
			dst := filepath.Join(trashDir, filepath.Base(p))
			if err := os.Rename(p, dst); err != nil {
				return "", err
			}
			if p == coverPath {
				if err := os.WriteFile(coverPath, newUserFile, 0o666); err != nil {
					return "", err
				}
			}
			moved = dst
			return dst, nil
		})
		installSync(t, "Delete:before-trash-cover", func() {
			replaceFileAt(t, coverPath, string(replacement), info.ModTime())
		})

		res := s.Delete(refOf(s, n))
		if res.OK || res.Code != 2008 || res.Op != "Delete" {
			t.Fatalf("Delete() = %+v, want 2008", res)
		}
		if got, err := os.ReadFile(coverPath); err != nil || !bytes.Equal(got, newUserFile) {
			t.Errorf("new same-name cover was overwritten: %q, %v", got, err)
		}
		if got, err := os.ReadFile(moved); err != nil || !bytes.Equal(got, replacement) {
			t.Errorf("trashed replacement cover lost: %q, %v", got, err)
		}
		if _, err := os.Stat(filepath.Join(root, "notes", "三月.md")); err != nil {
			t.Errorf("note missing after failed cover restore: %v", err)
		}
		paths, _ := snapshotServiceIndex(s)
		if !slices.Equal(paths[n.ID], []string{"notes/三月.md"}) {
			t.Errorf("index changed after failed cover restore: %v", paths)
		}
	})

	t.Run("note conflict", func(t *testing.T) {
		s, root, n, coverPath, coverData := setupSaveWithCover(t)
		notePath := filepath.Join(root, "notes", "三月.md")
		original := readFile(t, notePath)
		replacement := replacementForMode(t, original, "same id new content")
		newUserFile := []byte("新出现的同名正文文件")
		trashDir := t.TempDir()
		movedNote := ""
		stubTrash(t, func(p string) (string, error) {
			dst := filepath.Join(trashDir, filepath.Base(p))
			if err := os.Rename(p, dst); err != nil {
				return "", err
			}
			if p == notePath {
				if err := os.WriteFile(notePath, newUserFile, 0o666); err != nil {
					return "", err
				}
				movedNote = dst
			}
			return dst, nil
		})
		installSync(t, "Delete:before-trash-note", func() {
			replaceFileAt(t, notePath, replacement, time.UnixMilli(n.MTime))
		})

		res := s.Delete(refOf(s, n))
		if res.OK || res.Code != 2008 || res.Op != "Delete" {
			t.Fatalf("Delete() = %+v, want 2008", res)
		}
		if got, err := os.ReadFile(notePath); err != nil || !bytes.Equal(got, newUserFile) {
			t.Errorf("new same-name note was overwritten: %q, %v", got, err)
		}
		if got, err := os.ReadFile(movedNote); err != nil || got == nil || string(got) != replacement {
			t.Errorf("trashed replacement note lost: %q, %v", got, err)
		}
		if got, err := os.ReadFile(coverPath); err != nil || !bytes.Equal(got, coverData) {
			t.Errorf("cover was not restored: %q, %v", got, err)
		}
		paths, _ := snapshotServiceIndex(s)
		if !slices.Equal(paths[n.ID], []string{"notes/三月.md"}) {
			t.Errorf("index changed after failed note restore: %v", paths)
		}
	})
}

func TestDeleteSkipsCoverRemovedAfterSnapshot(t *testing.T) {
	s, root, n, coverPath, _ := setupSaveWithCover(t)
	notePath := filepath.Join(root, "notes", "三月.md")
	trashCalls := stubTrash(t, moveTrash(t))
	fired := installSync(t, "Delete:before-trash-cover", func() {
		if err := os.Remove(coverPath); err != nil {
			t.Fatal(err)
		}
	})

	res := s.Delete(refOf(s, n))
	if !res.OK {
		t.Fatalf("Delete() = %+v, want success after cover disappeared", res)
	}
	if !*fired {
		t.Fatal("sync point Delete:before-trash-cover was not hit")
	}
	if len(*trashCalls) != 1 || (*trashCalls)[0] != notePath {
		t.Errorf("trash received %v, want only the note %s", *trashCalls, notePath)
	}
	if _, err := os.Stat(notePath); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("note still exists: %v", err)
	}
	if _, err := os.Stat(coverPath); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("removed cover reappeared: %v", err)
	}
	paths, _ := snapshotServiceIndex(s)
	if len(paths) != 0 {
		t.Errorf("index after delete = %v, want empty", paths)
	}
}

func TestUpdateMetaSkipsOldCoverRemovedBeforeCommit(t *testing.T) {
	t.Run("clear cover", func(t *testing.T) {
		s, root, n, coverPath, _ := setupSaveWithCover(t)
		fired := installSync(t, "updateMeta:before-commit", func() {
			if err := os.Remove(coverPath); err != nil {
				t.Fatal(err)
			}
		})
		res := s.UpdateMeta(MetaInput{ID: n.ID, Path: n.Path, BaseMTime: n.MTime, Gen: genOf(s), Cover: &CoverInput{Data: ""}})
		if !res.OK {
			t.Fatalf("UpdateMeta() = %+v, want success after old cover vanished", res)
		}
		if !*fired {
			t.Fatal("sync point updateMeta:before-commit was not hit")
		}
		got := res.Data.(note.Note)
		if got.Cover != "" {
			t.Errorf("cover = %q, want cleared", got.Cover)
		}
		if content := readFile(t, filepath.Join(root, "notes", "三月.md")); strings.Contains(content, "cover:") {
			t.Errorf("cover reference remains on disk: %q", content)
		}
		if _, err := os.Stat(coverPath); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("removed cover reappeared: %v", err)
		}
		paths, _ := snapshotServiceIndex(s)
		if !slices.Equal(paths[n.ID], []string{"notes/三月.md"}) {
			t.Errorf("index changed after cover removal: %v", paths)
		}
	})

	t.Run("replace cover", func(t *testing.T) {
		s, root, n, coverPath, _ := setupSaveWithCover(t)
		newCover := b64(coverPNG(t, 6, 6, true))
		fired := installSync(t, "updateMeta:before-commit", func() {
			if err := os.Remove(coverPath); err != nil {
				t.Fatal(err)
			}
		})
		res := s.UpdateMeta(MetaInput{ID: n.ID, Path: n.Path, BaseMTime: n.MTime, Gen: genOf(s), Cover: &CoverInput{Data: newCover}})
		if !res.OK {
			t.Fatalf("UpdateMeta() = %+v, want success after old cover vanished", res)
		}
		if !*fired {
			t.Fatal("sync point updateMeta:before-commit was not hit")
		}
		got := res.Data.(note.Note)
		if got.Cover == "" || got.Cover == n.Cover || !coverRelPattern("7f3a2c", ".png").MatchString(got.Cover) {
			t.Errorf("cover = %q, want a new cover path", got.Cover)
		}
		newCoverPath := filepath.Join(root, filepath.FromSlash(got.Cover))
		if info, err := os.Stat(newCoverPath); err != nil || info.Size() == 0 {
			t.Errorf("new cover missing: %v, %v", info, err)
		}
		if content := readFile(t, filepath.Join(root, "notes", "三月.md")); !strings.Contains(content, got.Cover) {
			t.Errorf("new cover reference not on disk: %q", content)
		}
		if _, err := os.Stat(coverPath); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("removed old cover reappeared: %v", err)
		}
	})
}

func TestUpdateMetaRejectsCoverErrorsBeforeCommit(t *testing.T) {
	t.Run("same size and time replacement", func(t *testing.T) {
		s, root, n, coverPath, coverData := setupSaveWithCover(t)
		info, err := os.Stat(coverPath)
		if err != nil {
			t.Fatal(err)
		}
		replacement := append([]byte(nil), coverData...)
		replacement[len(replacement)-1] ^= 0xff
		noteBefore := readFile(t, filepath.Join(root, "notes", "三月.md"))
		installSync(t, "updateMeta:before-commit", func() {
			replaceFileAt(t, coverPath, string(replacement), info.ModTime())
		})
		res := s.UpdateMeta(MetaInput{ID: n.ID, Path: n.Path, BaseMTime: n.MTime, Gen: genOf(s), Cover: &CoverInput{Data: ""}})
		if res.OK || res.Code != 2004 || res.Op != "UpdateMeta" {
			t.Fatalf("UpdateMeta() = %+v, want 2004", res)
		}
		if got, err := os.ReadFile(coverPath); err != nil || !bytes.Equal(got, replacement) {
			t.Errorf("replacement cover changed: %q, %v", got, err)
		}
		if got := readFile(t, filepath.Join(root, "notes", "三月.md")); got != noteBefore {
			t.Errorf("note changed after rejected cover update: %q", got)
		}
	})

	t.Run("cover became a directory", func(t *testing.T) {
		s, root, n, coverPath, _ := setupSaveWithCover(t)
		noteBefore := readFile(t, filepath.Join(root, "notes", "三月.md"))
		installSync(t, "updateMeta:before-commit", func() {
			if err := os.Remove(coverPath); err != nil {
				t.Fatal(err)
			}
			if err := os.Mkdir(coverPath, 0o755); err != nil {
				t.Fatal(err)
			}
		})
		res := s.UpdateMeta(MetaInput{ID: n.ID, Path: n.Path, BaseMTime: n.MTime, Gen: genOf(s), Cover: &CoverInput{Data: ""}})
		if res.OK || res.Code != 2003 || res.Op != "UpdateMeta" {
			t.Fatalf("UpdateMeta() = %+v, want 2003 read failure for a directory cover", res)
		}
		if info, err := os.Stat(coverPath); err != nil || !info.IsDir() {
			t.Errorf("directory cover changed: %v, %v", info, err)
		}
		if got := readFile(t, filepath.Join(root, "notes", "三月.md")); got != noteBefore {
			t.Errorf("note changed after directory cover error: %q", got)
		}
	})

	t.Run("unreadable cover", func(t *testing.T) {
		s, root, n, coverPath, coverData := setupSaveWithCover(t)
		noteBefore := readFile(t, filepath.Join(root, "notes", "三月.md"))
		var unlock func()
		t.Cleanup(func() {
			if unlock != nil {
				unlock()
			}
		})
		installSync(t, "updateMeta:before-commit", func() {
			unlock = lockFileExclusive(t, coverPath)
		})
		res := s.UpdateMeta(MetaInput{ID: n.ID, Path: n.Path, BaseMTime: n.MTime, Gen: genOf(s), Cover: &CoverInput{Data: ""}})
		if res.OK || res.Code != 2003 || res.Op != "UpdateMeta" {
			t.Fatalf("UpdateMeta() = %+v, want 2003 read failure for unreadable cover", res)
		}
		if unlock != nil {
			unlock()
		}
		if got, err := os.ReadFile(coverPath); err != nil || !bytes.Equal(got, coverData) {
			t.Errorf("cover changed after unreadable check: %q, %v", got, err)
		}
		if got := readFile(t, filepath.Join(root, "notes", "三月.md")); got != noteBefore {
			t.Errorf("note changed after unreadable cover error: %q", got)
		}
	})
}

func TestCodeOfBootConfigFailures(t *testing.T) {
	cases := []struct {
		name string
		err  error
		want errs.Code
	}{
		{"backup failed", fmt.Errorf("boot: load config: %w", boot.ErrBackupFailed), errs.WriteFailed},
		{"save config failed", fmt.Errorf("boot: save config: %w", boot.ErrSaveConfig), errs.WriteFailed},
		{"save config and rollback", errors.Join(txn.ErrRollbackFailed, fmt.Errorf("save: %w", boot.ErrSaveConfig)), errs.RollbackFailed},
		{"backup and rollback", errors.Join(boot.ErrBackupFailed, txn.ErrRollbackFailed), errs.RollbackFailed},
	}
	for _, c := range cases {
		if got := codeOf(c.err); got != c.want {
			t.Errorf("%s: codeOf(%v) = %d, want %d", c.name, c.err, got, c.want)
		}
	}
}

func TestPickRootConfigSaveFailureMapsToWriteFailed(t *testing.T) {
	s, appData, active := startServiceWithPending(t)
	stateBefore := bootStateOf(t, s)
	newRoot := t.TempDir()
	oldPick := pickDirectory
	t.Cleanup(func() { pickDirectory = oldPick })
	pickDirectory = func(mygo.OpenDialogOptions) ([]string, error) { return []string{newRoot}, nil }
	makeConfigSaveFail(t, appData)

	res := s.PickRoot(context.Background())
	if res.OK || res.Code != 2002 || res.Op != "PickRoot" {
		t.Fatalf("PickRoot() = %+v, want 2002 WriteFailed", res)
	}
	state := bootStateOf(t, s)
	if state.Root == nil || *state.Root != active || !slices.Equal(state.Pending, stateBefore.Pending) {
		t.Errorf("state after failed save = %+v, want active root and pending kept", state)
	}
}
