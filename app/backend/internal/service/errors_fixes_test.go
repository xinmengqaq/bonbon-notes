package service

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"syscall"
	"testing"

	"tangzhi/internal/atomic"
	"tangzhi/internal/errs"
	"tangzhi/internal/library"
	"tangzhi/internal/note"
	"tangzhi/internal/txn"
)

func snapshotServiceIndex(s *Service) (map[string][]string, map[string]note.Note) {
	s.mu.Lock()
	defer s.mu.Unlock()
	paths := make(map[string][]string, len(s.paths))
	for id, rels := range s.paths {
		paths[id] = slices.Clone(rels)
	}
	seen := make(map[string]note.Note, len(s.seen))
	for rel, n := range s.seen {
		seen[rel] = n
	}
	return paths, seen
}

func assertServiceIndexUnchanged(t *testing.T, s *Service, paths map[string][]string, seen map[string]note.Note) {
	t.Helper()
	nextPaths, nextSeen := snapshotServiceIndex(s)
	if !reflect.DeepEqual(nextPaths, paths) {
		t.Errorf("index paths changed after the failed write: %v, want %v", nextPaths, paths)
	}
	if !reflect.DeepEqual(nextSeen, seen) {
		t.Errorf("seen records changed after the failed write: %v, want %v", nextSeen, seen)
	}
}

func occupyDirWithFile(t *testing.T, root, dir string) string {
	t.Helper()
	full := filepath.Join(root, filepath.FromSlash(dir))
	if err := os.RemoveAll(full); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
		t.Fatal(err)
	}
	content := "占位文件：" + dir
	if err := os.WriteFile(full, []byte(content), 0o666); err != nil {
		t.Fatal(err)
	}
	return content
}

func notePaths(t *testing.T, root string) []string {
	t.Helper()
	rels, err := library.Scan(root)
	if err != nil {
		t.Fatal(err)
	}
	slices.Sort(rels)
	return rels
}

func TestCreateWritesTheRootEvenWhenLegacyNotesIsAFile(t *testing.T) {
	root := t.TempDir()
	s := startWith(t, root)
	content := occupyDirWithFile(t, root, "notes")
	title := "待办"

	res := s.Create(withGen(s, MetaInput{Title: &title}))

	if !res.OK {
		t.Fatalf("Create() = %+v, want success without touching notes/", res)
	}
	if got := res.Data.(note.Note).Path; got != "待办.md" {
		t.Errorf("path = %q, want root-level note", got)
	}
	if got := readFile(t, filepath.Join(root, "notes")); got != content {
		t.Errorf("the legacy notes file was changed: %q", got)
	}
	if got := notePaths(t, root); !slices.Equal(got, []string{"待办.md"}) {
		t.Errorf("notes = %v, want [待办.md]", got)
	}
	assertDirsEmpty(t, root, library.StagedDir, library.JournalDir)
}

func TestCreateWithCoverFailsWithWriteFailedWhenCoversIsAFile(t *testing.T) {
	root := t.TempDir()
	s := startWith(t, root)
	paths, seen := snapshotServiceIndex(s)
	content := occupyDirWithFile(t, root, library.CoversDir)
	title := "带封面"

	res := s.Create(withGen(s, MetaInput{Title: &title, Cover: &CoverInput{Data: b64(coverPNG(t, 8, 8, true))}}))

	if res.OK || res.Code != int(errs.WriteFailed) || res.Op != "Create" {
		t.Fatalf("Create() = %+v, want 2002 WriteFailed with op Create", res)
	}
	assertServiceIndexUnchanged(t, s, paths, seen)
	if got := readFile(t, filepath.Join(root, filepath.FromSlash(library.CoversDir))); got != content {
		t.Errorf("the file occupying covers/ was changed: %q", got)
	}
	if got := notePaths(t, root); len(got) != 0 {
		t.Errorf("a failed create wrote note files: %v", got)
	}
	assertDirsEmpty(t, root, library.StagedDir, library.JournalDir)
}

func TestUpdateMetaCoverFailsWithWriteFailedWhenCoversIsAFile(t *testing.T) {
	s, root, n := setupSave(t)
	paths, seen := snapshotServiceIndex(s)
	path := filepath.Join(root, "notes", "三月.md")
	before := readFile(t, path)
	content := occupyDirWithFile(t, root, library.CoversDir)

	res := s.UpdateMeta(MetaInput{ID: n.ID, Path: n.Path, BaseMTime: n.MTime, Gen: genOf(s), Cover: &CoverInput{Data: b64(coverPNG(t, 8, 8, true))}})

	if res.OK || res.Code != int(errs.WriteFailed) || res.Op != "UpdateMeta" {
		t.Fatalf("UpdateMeta() = %+v, want 2002 WriteFailed with op UpdateMeta", res)
	}
	assertServiceIndexUnchanged(t, s, paths, seen)
	if readFile(t, path) != before {
		t.Error("a failed cover update changed the note")
	}
	if got := readFile(t, filepath.Join(root, filepath.FromSlash(library.CoversDir))); got != content {
		t.Errorf("the file occupying covers/ was changed: %q", got)
	}
	assertDirsEmpty(t, root, library.StagedDir, library.JournalDir)
}

func TestDuplicateCoverFailsWithWriteFailedWhenCoversIsAFile(t *testing.T) {
	root := t.TempDir()
	s := startWith(t, root)
	writeNote(t, root, "pics/a.png", string(coverPNG(t, 4, 4, true)))
	writeNote(t, root, "notes/源.md", "---\nid: src1\ncover: pics/a.png\ncreated: 2026-12-01T09:00:00Z\nupdated: 2026-12-01T09:00:00Z\n---\n正文\n")
	src := findNote(t, listed(t, s), "notes/源.md")
	paths, seen := snapshotServiceIndex(s)
	before := readFile(t, filepath.Join(root, "notes", "源.md"))
	coverBefore, err := os.ReadFile(filepath.Join(root, "pics", "a.png"))
	if err != nil {
		t.Fatal(err)
	}
	content := occupyDirWithFile(t, root, library.CoversDir)

	res := s.Duplicate(refOf(s, src))

	if res.OK || res.Code != int(errs.WriteFailed) || res.Op != "Duplicate" {
		t.Fatalf("Duplicate() = %+v, want 2002 WriteFailed with op Duplicate", res)
	}
	assertServiceIndexUnchanged(t, s, paths, seen)
	if readFile(t, filepath.Join(root, "notes", "源.md")) != before {
		t.Error("source note changed")
	}
	if after, _ := os.ReadFile(filepath.Join(root, "pics", "a.png")); !slices.Equal(after, coverBefore) {
		t.Error("source external cover changed")
	}
	if got := readFile(t, filepath.Join(root, filepath.FromSlash(library.CoversDir))); got != content {
		t.Errorf("the file occupying covers/ was changed: %q", got)
	}
	if got := notePaths(t, root); len(got) != 1 || got[0] != "notes/源.md" {
		t.Errorf("notes after a failed duplicate = %v", got)
	}
	assertDirsEmpty(t, root, library.StagedDir, library.JournalDir)
}

func TestSaveImageFailsWithWriteFailedWhenMediaIsAFile(t *testing.T) {
	root := t.TempDir()
	s := startWith(t, root)
	title := "带图"
	n := mustCreate(t, s, MetaInput{Title: &title})
	paths, seen := snapshotServiceIndex(s)
	notePath := filepath.Join(root, filepath.FromSlash(n.Path))
	before := readFile(t, notePath)
	content := occupyDirWithFile(t, root, library.MediaDir)

	res := s.SaveImage(imageOf(s, n, b64(coverPNG(t, 8, 8, true))))

	if res.OK || res.Code != int(errs.WriteFailed) || res.Op != "SaveImage" {
		t.Fatalf("SaveImage() = %+v, want 2002 WriteFailed with op SaveImage", res)
	}
	assertServiceIndexUnchanged(t, s, paths, seen)
	if got := readFile(t, filepath.Join(root, filepath.FromSlash(library.MediaDir))); got != content {
		t.Errorf("the file occupying media/ was changed: %q", got)
	}
	if readFile(t, notePath) != before {
		t.Error("a failed image save changed the note")
	}
}

func TestSaveBodyReadFailureStaysReadFailed(t *testing.T) {
	s, root, n := setupSave(t)
	path := filepath.Join(root, "notes", "三月.md")
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(path, "blocker"), 0o755); err != nil {
		t.Fatal(err)
	}

	res := s.SaveBody(saveOf(s, n, "\n不该写\n"))

	if res.OK || res.Code != int(errs.ReadFailed) || res.Op != "SaveBody" {
		t.Fatalf("SaveBody() = %+v, want 2003 ReadFailed", res)
	}
	if info, err := os.Stat(path); err != nil || !info.IsDir() {
		t.Errorf("the directory at the note path was replaced: %v, %v", info, err)
	}
}

// 回滚失败与目标变更一起包装时必须是 2008；普通的外部目标变更仍是 2004。
func TestCodeOfRollbackFailedTakesPriorityOverTargetChanged(t *testing.T) {
	combined := fmt.Errorf("%w while undoing (%w): %w", txn.ErrRollbackFailed, txn.ErrTargetChanged, errors.New("boom"))
	cases := []struct {
		err  error
		want errs.Code
	}{
		{combined, errs.RollbackFailed},
		{errors.Join(txn.ErrRollbackFailed, txn.ErrTargetChanged), errs.RollbackFailed},
		{txn.ErrRollbackFailed, errs.RollbackFailed},
		{txn.ErrTargetChanged, errs.ExternallyChanged},
		{fmt.Errorf("txn: replace: %w", txn.ErrTargetChanged), errs.ExternallyChanged},
	}
	for _, c := range cases {
		if got := codeOf(c.err); got != c.want {
			t.Errorf("codeOf(%v) = %d, want %d", c.err, got, c.want)
		}
	}
}

func TestCodeOfWriteContexts(t *testing.T) {
	cases := []struct {
		err  error
		want errs.Code
	}{
		{writeError(fs.ErrPermission), errs.StoreNotWritable},
		{writeError(&fs.PathError{Op: "mkdir", Path: "notes", Err: syscall.ENOSPC}), errs.DiskFull},
		{writeError(&fs.PathError{Op: "mkdir", Path: "notes", Err: syscall.EINVAL}), errs.WriteFailed},
		{&fs.PathError{Op: "read", Path: "x", Err: syscall.EINVAL}, errs.CodeGeneric},
		{&atomic.Error{Path: "x", Err: fs.ErrPermission}, errs.StoreNotWritable},
	}
	for _, c := range cases {
		if got := codeOf(c.err); got != c.want {
			t.Errorf("codeOf(%v) = %d, want %d", c.err, got, c.want)
		}
	}
}
