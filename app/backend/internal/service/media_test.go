package service

import (
	"bytes"
	"encoding/base64"
	"encoding/json/jsontext"
	json "encoding/json/v2"
	"errors"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"

	"tangzhi/internal/library"
	"tangzhi/internal/media"
	"tangzhi/internal/note"
)

func writeBytes(path string, data []byte, _ os.FileMode) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	return os.WriteFile(path, data, 0o666)
}

func coverPNG(t *testing.T, w, h int, alpha bool) []byte {
	t.Helper()
	img := image.NewNRGBA(image.Rect(0, 0, w, h))
	a := uint8(0xFF)
	if alpha {
		a = 0x80
	}
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			img.SetNRGBA(x, y, color.NRGBA{R: uint8(x * 8), G: 0x40, B: uint8(y * 8), A: a})
		}
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func coverJPEG(t *testing.T, w, h int) []byte {
	t.Helper()
	img := image.NewNRGBA(image.Rect(0, 0, w, h))
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			img.SetNRGBA(x, y, color.NRGBA{R: 0x30, G: uint8(x * 8), B: uint8(y * 8), A: 0xFF})
		}
	}
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, img, &jpeg.Options{Quality: 90}); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func b64(b []byte) string { return base64.StdEncoding.EncodeToString(b) }

// coverRelPattern 只认应用封面目录、独立随机名与扩展名。
func coverRelPattern(ext string) *regexp.Regexp {
	return regexp.MustCompile("^" + regexp.QuoteMeta(library.CoversDir) + `/[a-z2-7]{12}` + regexp.QuoteMeta(ext) + "$")
}

func dirEmpty(t *testing.T, root, dir string) bool {
	t.Helper()
	ents, err := os.ReadDir(filepath.Join(root, filepath.FromSlash(dir)))
	if os.IsNotExist(err) {
		return true
	}
	if err != nil {
		t.Fatal(err)
	}
	return len(ents) == 0
}

func TestCreateWritesTheCoverAndTheNoteInOneTxn(t *testing.T) {
	root := t.TempDir()
	s := startWith(t, root)
	title := "带封面"

	n := mustCreate(t, s, MetaInput{Title: &title, Cover: &CoverInput{Data: b64(coverPNG(t, 8, 8, true))}})

	wantRel := library.CoversDir + "/" + "<12 base32>.png"
	if !coverRelPattern(".png").MatchString(n.Cover) {
		t.Errorf("cover = %q, want %s", n.Cover, wantRel)
	}
	data, err := os.ReadFile(filepath.Join(root, filepath.FromSlash(n.Cover)))
	if err != nil {
		t.Fatalf("the cover is not on disk: %v", err)
	}
	if ext, _ := media.Format(data); ext != ".png" {
		t.Errorf("stored cover = %q, want a png", ext)
	}
	content := readFile(t, filepath.Join(root, filepath.FromSlash(n.Path)))
	disk := note.Parse(n.Path, []byte(content), mustStat(t, filepath.Join(root, filepath.FromSlash(n.Path))).ModTime())
	if disk.Cover != n.Cover {
		t.Errorf("on disk = %+v", disk)
	}
	if !strings.Contains(content, "cover: "+n.Cover) {
		t.Errorf("frontmatter does not reference the cover:\n%s", content)
	}
	// 事务的令牌取自 md 那份文件 rename 前的 mtime，和磁盘上的一致。
	if n.MTime != mustStat(t, filepath.Join(root, filepath.FromSlash(n.Path))).ModTime().UnixMilli() {
		t.Errorf("returned mtime = %d, on disk %d", n.MTime, mustStat(t, filepath.Join(root, filepath.FromSlash(n.Path))).ModTime().UnixMilli())
	}
	if n.Path != "带封面.md" {
		t.Errorf("path = %q, want the new note in the library root", n.Path)
	}
	assertDirsEmpty(t, root, library.StagedDir, library.JournalDir)
}

func mustStat(t *testing.T, path string) os.FileInfo {
	t.Helper()
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	return info
}

func TestCreateWithABadCoverWritesNothing(t *testing.T) {
	for name, c := range map[string]struct {
		data string
		code int
	}{
		"unsupported": {b64([]byte("not an image")), 3001},
		"broken png":  {b64(append([]byte("\x89PNG\r\n\x1a\n"), []byte("garbage")...)), 3003},
		"bad base64":  {"!!!!", 3003},
	} {
		root := t.TempDir()
		s := startWith(t, root)
		title := "带封面"
		res := s.Create(withGen(s, MetaInput{Title: &title, Cover: &CoverInput{Data: c.data}}))
		if res.OK || res.Code != c.code || res.Op != "Create" {
			t.Errorf("%s: Create() = %+v, want %d", name, res, c.code)
		}
		if after := noteFiles(t, root); len(after) != 0 {
			t.Errorf("%s: a rejected create wrote notes: %v", name, after)
		}
		if !dirEmpty(t, root, library.CoversDir) {
			t.Errorf("%s: a rejected create wrote a cover", name)
		}
		if !dirEmpty(t, root, library.MediaDir) {
			t.Errorf("%s: a rejected create wrote to media/", name)
		}
	}
}

func TestUpdateMetaReplacesTheCover(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "notes/三月.md", "---\nid: 7f3a2c\ncover: "+library.CoversDir+"/7f3a2c.jpg\ntags: [日记]\n---\n正文\n")
	s := startWith(t, root)
	oldCover := filepath.Join(root, filepath.FromSlash(library.CoversDir), "7f3a2c.jpg")
	if err := writeBytes(oldCover, []byte("old cover"), 0o666); err != nil {
		t.Fatal(err)
	}
	n := findNote(t, listed(t, s), "notes/三月.md")

	got := mustUpdateMeta(t, s, MetaInput{Path: n.Path, BaseMTime: n.MTime, Gen: genOf(s), Cover: &CoverInput{Data: b64(coverPNG(t, 8, 8, true))}})

	if !coverRelPattern(".png").MatchString(got.Cover) {
		t.Errorf("cover = %q, want covers/7f3a2c-<8 base32>.png", got.Cover)
	}
	if _, err := os.Stat(oldCover); !errors.Is(err, os.ErrNotExist) {
		t.Error("the old cover is still there")
	}
	if _, err := os.Stat(filepath.Join(root, filepath.FromSlash(got.Cover))); err != nil {
		t.Errorf("the new cover is missing: %v", err)
	}
	content := readFile(t, filepath.Join(root, filepath.FromSlash(got.Path)))
	disk := note.Parse(got.Path, []byte(content), mustStat(t, filepath.Join(root, filepath.FromSlash(got.Path))).ModTime())
	if disk.Cover != got.Cover || disk.Body != "正文\n" {
		t.Errorf("on disk = %+v", disk)
	}
	if !strings.Contains(content, "tags:") {
		t.Error("the tags were dropped by a cover change")
	}
	assertDirsEmpty(t, root, library.StagedDir, library.JournalDir)
}

func TestUpdateMetaReplacesTheCoverEvenWhenTheExtensionStays(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "notes/三月.md", "---\nid: 7f3a2c\ncover: "+library.CoversDir+"/7f3a2c.jpg\n---\n正文\n")
	s := startWith(t, root)
	coverPath := filepath.Join(root, filepath.FromSlash(library.CoversDir), "7f3a2c.jpg")
	if err := writeBytes(coverPath, []byte("old cover"), 0o666); err != nil {
		t.Fatal(err)
	}
	n := findNote(t, listed(t, s), "notes/三月.md")

	// 不透明 JPEG 重编码后还是 .jpg：随机段让路径仍会变，旧图按 Remove 走。
	got := mustUpdateMeta(t, s, MetaInput{Path: n.Path, BaseMTime: n.MTime, Gen: genOf(s), Cover: &CoverInput{Data: "data:image/png;base64," + b64(coverPNG(t, 6, 6, false))}})

	if !coverRelPattern(".jpg").MatchString(got.Cover) {
		t.Errorf("cover = %q, want covers/7f3a2c-<8 base32>.jpg", got.Cover)
	}
	if _, err := os.Stat(coverPath); !errors.Is(err, os.ErrNotExist) {
		t.Error("the old cover is still there")
	}
	data, err := os.ReadFile(filepath.Join(root, filepath.FromSlash(got.Cover)))
	if err != nil {
		t.Fatal(err)
	}
	if ext, _ := media.Format(data); ext != ".jpg" {
		t.Errorf("stored cover = %q, want a jpg", ext)
	}
	// 换封面也要给对保存令牌：换完还能按返回的 mtime 存正文。
	if saved := s.SaveBody(SaveInput{Path: n.Path, Body: "改过\n", BaseMTime: got.MTime, Gen: genOf(s)}); !saved.OK {
		t.Errorf("SaveBody() after a cover change = %+v", saved)
	}
	assertDirsEmpty(t, root, library.StagedDir, library.JournalDir)
}

func TestUpdateMetaClearsTheCover(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "notes/三月.md", "---\nid: 7f3a2c\ncover: "+library.CoversDir+"/7f3a2c.jpg\n---\n正文\n")
	s := startWith(t, root)
	coverPath := filepath.Join(root, filepath.FromSlash(library.CoversDir), "7f3a2c.jpg")
	if err := writeBytes(coverPath, []byte("old cover"), 0o666); err != nil {
		t.Fatal(err)
	}
	n := findNote(t, listed(t, s), "notes/三月.md")

	got := mustUpdateMeta(t, s, MetaInput{Path: n.Path, BaseMTime: n.MTime, Gen: genOf(s), Cover: &CoverInput{Data: ""}})

	if got.Cover != "" {
		t.Errorf("cover = %q, want empty", got.Cover)
	}
	if _, err := os.Stat(coverPath); !errors.Is(err, os.ErrNotExist) {
		t.Error("the cover file is still there")
	}
	content := readFile(t, filepath.Join(root, filepath.FromSlash(got.Path)))
	if strings.Contains(content, "cover:") {
		t.Errorf("the frontmatter still has a cover:\n%s", content)
	}
	if strings.Contains(content, "null") {
		t.Errorf("an empty cover leaked a null into the frontmatter:\n%s", content)
	}
	assertDirsEmpty(t, root, library.StagedDir, library.JournalDir)
}

func TestUpdateMetaLeavesExternalCoversAlone(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "notes/三月.md", "---\nid: 7f3a2c\ncover: media/2026/mine.png\n---\n正文\n")
	external := filepath.Join(root, "media", "2026", "mine.png")
	if err := os.MkdirAll(filepath.Dir(external), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := writeBytes(external, coverPNG(t, 4, 4, true), 0o666); err != nil {
		t.Fatal(err)
	}
	s := startWith(t, root)
	n := findNote(t, listed(t, s), "notes/三月.md")

	// 清空封面只去掉引用，不删用户自己的图。
	got := mustUpdateMeta(t, s, MetaInput{Path: n.Path, BaseMTime: n.MTime, Gen: genOf(s), Cover: &CoverInput{Data: ""}})
	if got.Cover != "" {
		t.Errorf("cover = %q", got.Cover)
	}
	if _, err := os.Stat(external); err != nil {
		t.Errorf("the external cover was removed: %v", err)
	}

	// 换成自己的封面也不碰外部图。
	got = mustUpdateMeta(t, s, MetaInput{Path: got.Path, BaseMTime: got.MTime, Gen: genOf(s), Cover: &CoverInput{Data: b64(coverPNG(t, 4, 4, true))}})
	if got.Cover == "" || got.Cover == "media/2026/mine.png" {
		t.Errorf("cover = %q", got.Cover)
	}
	if _, err := os.Stat(external); err != nil {
		t.Errorf("the external cover was removed on replace: %v", err)
	}
}

func TestUpdateMetaRejectsABadCoverWithoutWriting(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "notes/三月.md", "---\nid: 7f3a2c\ncover: "+library.CoversDir+"/7f3a2c.png\ntags: [日记]\n---\n正文\n")
	s := startWith(t, root)
	coverPath := filepath.Join(root, filepath.FromSlash(library.CoversDir), "7f3a2c.png")
	if err := writeBytes(coverPath, []byte("old cover"), 0o666); err != nil {
		t.Fatal(err)
	}
	n := findNote(t, listed(t, s), "notes/三月.md")
	mdPath := filepath.Join(root, "notes", "三月.md")
	before := readFile(t, mdPath)

	for name, c := range map[string]struct {
		data string
		code int
	}{
		"unsupported": {b64([]byte("not an image")), 3001},
		"broken png":  {b64(append([]byte("\x89PNG\r\n\x1a\n"), []byte("garbage")...)), 3003},
	} {
		res := s.UpdateMeta(MetaInput{Path: n.Path, BaseMTime: n.MTime, Gen: genOf(s), Cover: &CoverInput{Data: c.data}})
		if res.OK || res.Code != c.code || res.Op != "UpdateMeta" {
			t.Errorf("%s: UpdateMeta() = %+v, want %d", name, res, c.code)
		}
	}
	if after := readFile(t, mdPath); after != before {
		t.Error("a rejected cover changed the note")
	}
	if got, err := os.ReadFile(coverPath); err != nil || string(got) != "old cover" {
		t.Errorf("a rejected cover changed the old file: %q, %v", got, err)
	}
	assertDirsEmpty(t, root, library.StagedDir, library.JournalDir)
}

func TestUpdateMetaChangesTitleAndCoverTogether(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "notes/三月.md", "---\nid: 7f3a2c\ntags: [日记]\n---\n正文\n")
	s := startWith(t, root)
	n := findNote(t, listed(t, s), "notes/三月.md")
	title := "四月"

	got := mustUpdateMeta(t, s, MetaInput{Path: n.Path, BaseMTime: n.MTime, Gen: genOf(s), Title: &title, Cover: &CoverInput{Data: b64(coverPNG(t, 5, 5, true))}})

	if got.Path != "notes/四月.md" || got.Title != "四月" {
		t.Errorf("path/title = %q/%q", got.Path, got.Title)
	}
	if !coverRelPattern(".png").MatchString(got.Cover) {
		t.Errorf("cover = %q, want covers/7f3a2c-<8 base32>.png", got.Cover)
	}
	content := readFile(t, filepath.Join(root, filepath.FromSlash(got.Path)))
	disk := note.Parse(got.Path, []byte(content), mustStat(t, filepath.Join(root, filepath.FromSlash(got.Path))).ModTime())
	if disk.Cover != got.Cover || disk.Body != "正文\n" {
		t.Errorf("on disk = %+v", disk)
	}
	if _, err := os.Stat(filepath.Join(root, "notes", "三月.md")); !errors.Is(err, os.ErrNotExist) {
		t.Error("the old file is still there")
	}
	if _, err := os.Stat(filepath.Join(root, filepath.FromSlash(got.Cover))); err != nil {
		t.Errorf("the cover is missing: %v", err)
	}
	assertDirsEmpty(t, root, library.StagedDir, library.JournalDir)
}

func TestDuplicateCopiesTheCover(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "notes/三月.md", "---\nid: 7f3a2c\ncover: "+library.CoversDir+"/7f3a2c.png\n---\n正文\n")
	s := startWith(t, root)
	srcCover := filepath.Join(root, filepath.FromSlash(library.CoversDir), "7f3a2c.png")
	srcBytes := coverPNG(t, 6, 6, true)
	if err := writeBytes(srcCover, srcBytes, 0o666); err != nil {
		t.Fatal(err)
	}
	src := findNote(t, listed(t, s), "notes/三月.md")

	dup := mustDuplicate(t, s, src)

	if !coverRelPattern(".png").MatchString(dup.Cover) {
		t.Errorf("cover = %q, want %s/<12 base32>.png", dup.Cover, library.CoversDir)
	}
	dupCover := filepath.Join(root, filepath.FromSlash(dup.Cover))
	data, err := os.ReadFile(dupCover)
	if err != nil {
		t.Fatalf("the copy has no cover: %v", err)
	}
	if !bytes.Equal(data, srcBytes) {
		t.Error("the cover was re-encoded instead of copied")
	}
	if _, err := os.Stat(srcCover); err != nil {
		t.Errorf("the source cover is gone: %v", err)
	}
	assertDirsEmpty(t, root, library.StagedDir, library.JournalDir)

	// 删副本：只有副本的封面进回收站，源封面不动。
	trashed := stubTrash(t, moveTrash(t))
	if res := s.Delete(refOf(s, dup)); !res.OK {
		t.Fatalf("Delete(copy) = %+v", res)
	}
	if _, err := os.Stat(srcCover); err != nil {
		t.Errorf("deleting the copy removed the source cover: %v", err)
	}
	if _, err := os.Stat(dupCover); !errors.Is(err, os.ErrNotExist) {
		t.Error("the copy cover was not trashed")
	}
	if len(*trashed) != 2 {
		t.Errorf("trash received %v, want the copy's cover and md", *trashed)
	}
}

func TestDuplicateWithoutAReadableCoverStillCopies(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "notes/三月.md", "---\nid: 7f3a2c\ncover: "+library.CoversDir+"/7f3a2c.png\n---\n正文\n")
	s := startWith(t, root)
	src := findNote(t, listed(t, s), "notes/三月.md")

	dup := mustDuplicate(t, s, src)

	if dup.Cover != "" {
		t.Errorf("cover = %q, want the copy to go on without it", dup.Cover)
	}
	if dup.Body != src.Body || dup.Path != "notes/三月 (2).md" {
		t.Errorf("copy = %+v", dup)
	}
}

func TestDeleteTrashesTheNoteAndItsCover(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "notes/三月.md", "---\nid: 7f3a2c\ncover: "+library.CoversDir+"/7f3a2c.png\n---\n正文\n")
	s := startWith(t, root)
	coverPath := filepath.Join(root, filepath.FromSlash(library.CoversDir), "7f3a2c.png")
	if err := writeBytes(coverPath, coverPNG(t, 4, 4, true), 0o666); err != nil {
		t.Fatal(err)
	}
	n := findNote(t, listed(t, s), "notes/三月.md")
	trashDir := t.TempDir()
	got := stubTrash(t, func(p string) (string, error) {
		dst := filepath.Join(trashDir, filepath.Base(p))
		if err := os.Rename(p, dst); err != nil {
			return "", err
		}
		return dst, nil
	})

	res := s.Delete(refOf(s, n))

	if !res.OK {
		t.Fatalf("Delete() = %+v", res)
	}
	if len(*got) != 2 {
		t.Fatalf("trash received %v, want the cover and then the md", *got)
	}
	if (*got)[0] != coverPath {
		t.Errorf("trash got %q first, want the cover %q", (*got)[0], coverPath)
	}
	if _, err := os.Stat(coverPath); !errors.Is(err, os.ErrNotExist) {
		t.Error("the cover is still there")
	}
	if _, err := os.Stat(filepath.Join(root, "notes", "三月.md")); !errors.Is(err, os.ErrNotExist) {
		t.Error("the note is still there")
	}
}

func TestDeleteKeepsTheNoteWhenTheCoverCannotBeTrashed(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "notes/三月.md", "---\nid: 7f3a2c\ncover: "+library.CoversDir+"/7f3a2c.png\n---\n正文\n")
	s := startWith(t, root)
	coverPath := filepath.Join(root, filepath.FromSlash(library.CoversDir), "7f3a2c.png")
	if err := writeBytes(coverPath, coverPNG(t, 4, 4, true), 0o666); err != nil {
		t.Fatal(err)
	}
	n := findNote(t, listed(t, s), "notes/三月.md")
	trashed := stubTrash(t, func(string) (string, error) { return "", errors.New("no recycle bin") })

	res := s.Delete(refOf(s, n))

	if res.OK || res.Code != 5002 || res.Op != "Delete" {
		t.Fatalf("Delete() = %+v, want 5002", res)
	}
	if len(*trashed) != 1 {
		t.Errorf("trash received %v, want only the cover attempt", *trashed)
	}
	if _, err := os.Stat(filepath.Join(root, "notes", "三月.md")); err != nil {
		t.Errorf("the note is gone after a failed cover trash: %v", err)
	}
	if _, err := os.Stat(coverPath); err != nil {
		t.Errorf("the cover is gone after a failed trash: %v", err)
	}
}

func TestDeleteRollsTheCoverBackWhenTheNoteFails(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "notes/三月.md", "---\nid: 7f3a2c\ncover: "+library.CoversDir+"/7f3a2c.png\n---\n正文\n")
	s := startWith(t, root)
	coverPath := filepath.Join(root, filepath.FromSlash(library.CoversDir), "7f3a2c.png")
	coverBytes := coverPNG(t, 4, 4, true)
	if err := writeBytes(coverPath, coverBytes, 0o666); err != nil {
		t.Fatal(err)
	}
	n := findNote(t, listed(t, s), "notes/三月.md")
	trashDir := t.TempDir()
	stubTrash(t, func(p string) (string, error) {
		if strings.HasSuffix(p, ".md") {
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
		t.Fatalf("Delete() = %+v, want 5002 after rolling back", res)
	}
	if _, err := os.Stat(filepath.Join(root, "notes", "三月.md")); err != nil {
		t.Errorf("the note is gone: %v", err)
	}
	data, err := os.ReadFile(coverPath)
	if err != nil {
		t.Fatalf("the cover was not put back: %v", err)
	}
	if !bytes.Equal(data, coverBytes) {
		t.Error("the cover came back with different bytes")
	}
}

func TestDeleteReportsAFailedRollback(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "notes/三月.md", "---\nid: 7f3a2c\ncover: "+library.CoversDir+"/7f3a2c.png\n---\n正文\n")
	s := startWith(t, root)
	if err := writeBytes(filepath.Join(root, filepath.FromSlash(library.CoversDir), "7f3a2c.png"), coverPNG(t, 4, 4, true), 0o666); err != nil {
		t.Fatal(err)
	}
	n := findNote(t, listed(t, s), "notes/三月.md")
	// 封面进了回收后原位被占、md 又失败：拿不回来，只能报状态不确定。
	trashDir := t.TempDir()
	stubTrash(t, func(p string) (string, error) {
		if strings.HasSuffix(p, ".md") {
			return "", errors.New("md is locked")
		}
		dst := filepath.Join(trashDir, filepath.Base(p))
		if err := os.Rename(p, dst); err != nil {
			return "", err
		}
		if err := os.Mkdir(p, 0o755); err != nil {
			return "", err
		}
		return dst, nil
	})

	res := s.Delete(refOf(s, n))

	if res.OK || res.Code != 2008 || res.Op != "Delete" {
		t.Fatalf("Delete() = %+v, want 2008", res)
	}
	if _, err := os.Stat(filepath.Join(root, "notes", "三月.md")); err != nil {
		t.Errorf("the note is gone: %v", err)
	}
}

func TestDeleteSkipsAMissingCover(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "notes/三月.md", "---\nid: 7f3a2c\ncover: "+library.CoversDir+"/7f3a2c.png\n---\n正文\n")
	s := startWith(t, root)
	n := findNote(t, listed(t, s), "notes/三月.md")
	got := stubTrash(t, moveTrash(t))

	if res := s.Delete(refOf(s, n)); !res.OK {
		t.Fatalf("Delete() = %+v", res)
	}
	if len(*got) != 1 || !strings.HasSuffix((*got)[0], ".md") {
		t.Errorf("trash received %v, want only the md", *got)
	}
}

func TestDeleteSkipsACoverThatIsADirectory(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "notes/三月.md", "---\nid: 7f3a2c\ncover: "+library.CoversDir+"/7f3a2c.png\n---\n正文\n")
	s := startWith(t, root)
	dir := filepath.Join(root, filepath.FromSlash(library.CoversDir), "7f3a2c.png")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	n := findNote(t, listed(t, s), "notes/三月.md")
	got := stubTrash(t, moveTrash(t))

	if res := s.Delete(refOf(s, n)); !res.OK {
		t.Fatalf("Delete() = %+v", res)
	}
	if len(*got) != 1 || !strings.HasSuffix((*got)[0], ".md") {
		t.Errorf("trash received %v, want only the md", *got)
	}
	if _, err := os.Stat(dir); err != nil {
		t.Errorf("a directory that looks like a cover was removed: %v", err)
	}
}

func TestDeleteLeavesAnExternalCoverAlone(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "notes/三月.md", "---\nid: 7f3a2c\ncover: media/2026/pic.png\n---\n正文\n")
	external := filepath.Join(root, "media", "2026", "pic.png")
	if err := os.MkdirAll(filepath.Dir(external), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := writeBytes(external, coverPNG(t, 4, 4, true), 0o666); err != nil {
		t.Fatal(err)
	}
	s := startWith(t, root)
	n := findNote(t, listed(t, s), "notes/三月.md")
	got := stubTrash(t, moveTrash(t))

	if res := s.Delete(refOf(s, n)); !res.OK {
		t.Fatalf("Delete() = %+v", res)
	}
	if len(*got) != 1 || !strings.HasSuffix((*got)[0], ".md") {
		t.Errorf("trash received %v, want only the md", *got)
	}
	if _, err := os.Stat(external); err != nil {
		t.Errorf("the external cover was moved: %v", err)
	}
}

func TestSaveImageWritesUnderMediaAndReturnsThePath(t *testing.T) {
	root := t.TempDir()
	s := startWith(t, root)
	title := "带图"
	n := mustCreate(t, s, MetaInput{Title: &title})

	res := s.SaveImage(imageOf(s, n, b64(coverPNG(t, 8, 8, true))))

	if !res.OK {
		t.Fatalf("SaveImage() = %+v", res)
	}
	rel, isString := res.Data.(string)
	if !isString {
		t.Fatalf("data = %T, want a path string", res.Data)
	}
	if !regexp.MustCompile("^" + regexp.QuoteMeta(library.MediaDir) + `/[0-9]{4}/[a-z2-7]{12}` + regexp.QuoteMeta(".png") + "$").MatchString(rel) {
		t.Errorf("rel = %q, want the media dir under the app folder", rel)
	}
	data, err := os.ReadFile(filepath.Join(root, filepath.FromSlash(rel)))
	if err != nil {
		t.Fatalf("the image is not on disk: %v", err)
	}
	if ext, _ := media.Format(data); ext != ".png" {
		t.Errorf("stored image = %q, want a png", ext)
	}

	b, err := json.Marshal(res, jsontext.EscapeForJS(true))
	if err != nil {
		t.Fatal(err)
	}
	want := `{"ok":true,"data":"` + rel + `"}`
	if string(b) != want {
		t.Errorf("wire = %s, want %s", b, want)
	}
}

func TestSaveImageRejectsBadRequests(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "a.md", "---\nid: dup\n---\na\n")
	writeNote(t, root, "b.md", "---\nid: dup\n---\nb\n")
	writeNote(t, root, "c.md", "---\nid: solo\n---\nc\n")
	s := startWith(t, root)
	n := findNote(t, listed(t, s), "c.md")
	pngData := b64(coverPNG(t, 2, 2, true))

	wrongPath := imageOf(s, n, pngData)
	wrongPath.Path = "missing.md"
	missingPath := imageOf(s, n, pngData)
	missingPath.Path = ""
	missingGen := imageOf(s, n, pngData)
	missingGen.Gen = 0
	missingBase := imageOf(s, n, pngData)
	missingBase.BaseMTime = 0
	staleBase := imageOf(s, n, pngData)
	staleBase.BaseMTime = n.MTime - 1000
	badBase64 := imageOf(s, n, "!!!")
	notImage := imageOf(s, n, b64([]byte("nope")))

	for name, c := range map[string]struct {
		in   ImageInput
		code int
	}{
		"wrong path":   {wrongPath, 1001},
		"missing path": {missingPath, 1001},
		"missing gen":  {missingGen, 1001},
		"missing base": {missingBase, 1001},
		"stale base":   {staleBase, 2004},
		"bad base64":   {badBase64, 3003},
		"not an image": {notImage, 3001},
	} {
		if res := s.SaveImage(c.in); res.OK || res.Code != c.code || res.Op != "SaveImage" {
			t.Errorf("%s: SaveImage() = %+v, want %d", name, res, c.code)
		}
	}
	if !dirEmpty(t, root, library.MediaDir) {
		t.Error("a rejected SaveImage left files")
	}
}

func TestSaveImageWithoutRootIsNotFound(t *testing.T) {
	s := New(t.TempDir())
	in := ImageInput{Path: "x.md", Data: "eA==", BaseMTime: 1, Gen: 1}
	if res := s.SaveImage(in); res.OK || res.Code != 1001 {
		t.Errorf("SaveImage() = %+v, want 1001", res)
	}
}

func TestMediaHandlerServesTheCurrentRoot(t *testing.T) {
	root := t.TempDir()
	s := startWith(t, root)
	coverA := coverPNG(t, 2, 2, false)
	coverOld := coverPNG(t, 3, 2, true)
	for rel, body := range map[string][]byte{
		library.CoversDir + "/a.png":         coverA,
		library.LegacyCoversDir + "/old.png": coverOld,
	} {
		full := filepath.Join(root, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := writeBytes(full, body, 0o666); err != nil {
			t.Fatal(err)
		}
	}
	h := MediaHandler(s)

	for target, body := range map[string][]byte{
		"/.bonbon-notes/covers/a.png": coverA,
		"/covers/old.png":             coverOld,
	} {
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, target, nil))
		if rec.Code != http.StatusOK || !bytes.Equal(rec.Body.Bytes(), body) {
			t.Errorf("GET %s = %d %q, want 200 image bytes", target, rec.Code, rec.Body.String())
		}
	}

	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/notes/x.md", nil))
	if rec.Code != http.StatusNotFound {
		t.Errorf("GET note = %d, want 404", rec.Code)
	}

	empty := New(t.TempDir())
	rec = httptest.NewRecorder()
	MediaHandler(empty).ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/covers/a.png", nil))
	if rec.Code != http.StatusNotFound {
		t.Errorf("GET without root = %d, want 404", rec.Code)
	}
}

func TestMetaInputCoverShapeOnTheWire(t *testing.T) {
	b, err := json.Marshal(MetaInput{Cover: &CoverInput{Data: "x"}}, jsontext.EscapeForJS(true))
	if err != nil {
		t.Fatal(err)
	}
	if string(b) != `{"cover":{"data":"x"},"path":"","baseMtime":0,"gen":0}` {
		t.Errorf("wire = %s", b)
	}
	b, err = json.Marshal(MetaInput{}, jsontext.EscapeForJS(true))
	if err != nil {
		t.Fatal(err)
	}
	if string(b) != `{"path":"","baseMtime":0,"gen":0}` {
		t.Errorf("wire without a cover = %s, want no cover field", b)
	}
	body := "正文"
	b, err = json.Marshal(MetaInput{Body: &body}, jsontext.EscapeForJS(true))
	if err != nil {
		t.Fatal(err)
	}
	if string(b) != `{"body":"正文","path":"","baseMtime":0,"gen":0}` {
		t.Errorf("wire with a body = %s", b)
	}
}

func mediaPathTarget(rel string) string {
	parts := strings.Split(rel, "/")
	for i, part := range parts {
		parts[i] = url.PathEscape(part)
	}
	return "/" + strings.Join(parts, "/")
}

func TestExternalMediaCandidatesEmitInvalidationByGeneration(t *testing.T) {
	root := t.TempDir()
	s := startWith(t, root)
	gen := genOf(s)
	var got []MediaEvent
	s.emitMedia = func(ev MediaEvent) {
		got = append(got, ev)
	}
	h := MediaHandler(s)
	rel := "笔记/assets/图.png"
	target := mediaPathTarget(rel)
	full := filepath.Join(root, filepath.FromSlash(rel))

	// 首次请求按需安全供图：文件不存在先 404，同时登记候选（含暂时不存在的路径）。
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, target, nil))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("GET missing external image = %d, want 404", rec.Code)
	}
	s.pollWatch()
	if len(got) != 0 {
		t.Fatalf("media events before file exists = %+v, want none", got)
	}

	img := coverPNG(t, 2, 2, false)
	if err := writeBytes(full, img, 0o666); err != nil {
		t.Fatal(err)
	}
	s.pollWatch()
	if len(got) != 1 || got[0] != (MediaEvent{Path: rel, Gen: gen}) {
		t.Fatalf("media events after appear = %+v, want %s gen %d", got, rel, gen)
	}
	s.pollWatch()
	if len(got) != 1 {
		t.Fatalf("unchanged media emitted again: %+v", got)
	}
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, target, nil))
	if rec.Code != http.StatusOK || !bytes.Equal(rec.Body.Bytes(), img) {
		t.Fatalf("GET appeared external image = %d %q", rec.Code, rec.Body.String())
	}

	// 替换（大小变化）与删除各发一次；删除后基线更新不再重复。
	img2 := coverPNG(t, 3, 2, true)
	if err := writeBytes(full, img2, 0o666); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(full, time.Unix(1700000000, 0), time.Unix(1700000000, 0)); err != nil {
		t.Fatal(err)
	}
	s.pollWatch()
	if len(got) != 2 || got[1] != (MediaEvent{Path: rel, Gen: gen}) {
		t.Fatalf("media events after replace = %+v", got)
	}
	if err := os.Remove(full); err != nil {
		t.Fatal(err)
	}
	s.pollWatch()
	if len(got) != 3 || got[2] != (MediaEvent{Path: rel, Gen: gen}) {
		t.Fatalf("media events after delete = %+v", got)
	}
	s.pollWatch()
	if len(got) != 3 {
		t.Fatalf("delete emitted twice: %+v", got)
	}

	// 内部媒体目录不登记外部候选。
	internalRel := library.MediaDir + "/2026/internal.png"
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/"+internalRel, nil))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("GET missing internal image = %d, want 404", rec.Code)
	}
	if err := writeBytes(filepath.Join(root, filepath.FromSlash(internalRel)), coverPNG(t, 2, 2, false), 0o666); err != nil {
		t.Fatal(err)
	}
	s.pollWatch()
	if len(got) != 3 {
		t.Fatalf("internal media path tracked as external candidate: %+v", got)
	}

	// 换根后旧代际候选清空，旧路径变化不再发事件；旧观察也不能登记到新代际。
	oldRel := "笔记/assets/old.png"
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, mediaPathTarget(oldRel), nil))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("GET second missing external image = %d", rec.Code)
	}
	if err := writeBytes(filepath.Join(root, filepath.FromSlash(oldRel)), coverPNG(t, 2, 2, false), 0o666); err != nil {
		t.Fatal(err)
	}
	rootB := t.TempDir()
	s.setRoot(rootB)
	newGen := genOf(s)
	s.observeMedia(root, gen, "笔记/assets/stale.png", false, 0, 0)
	s.pollWatch()
	if len(got) != 3 {
		t.Fatalf("old generation candidate emitted after root switch: %+v", got)
	}
	if newGen <= gen {
		t.Fatalf("root switch did not advance generation: %d -> %d", gen, newGen)
	}
}

func TestExternalMediaAliasCandidateEmitsRequestedPath(t *testing.T) {
	root := t.TempDir()
	assets := filepath.Join(root, "assets")
	if err := os.MkdirAll(assets, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(assets, filepath.Join(root, "alias-assets")); err != nil {
		t.Logf("symlink unavailable; skipping alias candidate subcase: %v", err)
		return
	}
	s := startWith(t, root)
	gen := genOf(s)
	var got []MediaEvent
	s.emitMedia = func(ev MediaEvent) {
		got = append(got, ev)
	}
	h := MediaHandler(s)
	rel := "alias-assets/later.png"
	full := filepath.Join(assets, "later.png")

	// 别名路径暂时不存在时登记候选，不因规范目标是 assets/ 而改写事件路径。
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/"+rel, nil))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("GET missing alias = %d, want 404", rec.Code)
	}
	s.pollWatch()
	if len(got) != 0 {
		t.Fatalf("media events before alias target exists = %+v, want none", got)
	}

	img := coverPNG(t, 2, 2, false)
	if err := writeBytes(full, img, 0o666); err != nil {
		t.Fatal(err)
	}
	s.pollWatch()
	if len(got) != 1 || got[0] != (MediaEvent{Path: rel, Gen: gen}) {
		t.Fatalf("media events after alias target appears = %+v, want %s gen %d", got, rel, gen)
	}

	img2 := coverPNG(t, 3, 2, true)
	if err := writeBytes(full, img2, 0o666); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(full, time.Unix(1700000000, 0), time.Unix(1700000000, 0)); err != nil {
		t.Fatal(err)
	}
	s.pollWatch()
	if len(got) != 2 || got[1] != (MediaEvent{Path: rel, Gen: gen}) {
		t.Fatalf("media events after alias target replace = %+v, want %s gen %d", got, rel, gen)
	}
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/"+rel, nil))
	if rec.Code != http.StatusOK || !bytes.Equal(rec.Body.Bytes(), img2) {
		t.Fatalf("GET replaced alias image = %d %q", rec.Code, rec.Body.String())
	}
}

func TestLegacyRootCoversSurviveUpdateAndDelete(t *testing.T) {
	root := t.TempDir()
	legacyBytes := coverPNG(t, 4, 4, true)
	notes := map[string]string{
		"notes/replace.md": library.LegacyCoversDir + "/old-replace.png",
		"notes/clear.md":   library.LegacyCoversDir + "/old-clear.png",
		"notes/delete.md":  library.LegacyCoversDir + "/old-delete.png",
		"notes/batch.md":   library.LegacyCoversDir + "/old-batch.png",
	}
	for path, coverRel := range notes {
		writeNote(t, root, path, "---\nid: legacy\ncover: "+coverRel+"\n---\n正文\n")
		if err := writeBytes(filepath.Join(root, filepath.FromSlash(coverRel)), legacyBytes, 0o666); err != nil {
			t.Fatal(err)
		}
	}
	s := startWith(t, root)
	list := listed(t, s)
	trash := stubTrash(t, moveTrash(t))

	updated := mustUpdateMeta(t, s, MetaInput{
		Path: "notes/replace.md", BaseMTime: findNote(t, list, "notes/replace.md").MTime, Gen: genOf(s),
		Cover: &CoverInput{Data: b64(coverPNG(t, 6, 6, true))},
	})
	if updated.Cover == "" || updated.Cover == notes["notes/replace.md"] || !coverRelPattern(".png").MatchString(updated.Cover) {
		t.Errorf("replaced cover = %q, want a new app cover", updated.Cover)
	}
	cleared := mustUpdateMeta(t, s, MetaInput{
		Path: "notes/clear.md", BaseMTime: findNote(t, list, "notes/clear.md").MTime, Gen: genOf(s),
		Cover: &CoverInput{Data: ""},
	})
	if cleared.Cover != "" {
		t.Errorf("cleared cover = %q, want empty", cleared.Cover)
	}
	if res := s.Delete(refOf(s, findNote(t, list, "notes/delete.md"))); !res.OK {
		t.Fatalf("Delete() = %+v, want ok", res)
	}
	if res := s.DeleteItems(deleteItemsOf(s, findNote(t, list, "notes/batch.md"))); !res.OK {
		t.Fatalf("DeleteItems() = %+v, want ok", res)
	}

	for path, coverRel := range notes {
		if got, err := os.ReadFile(filepath.Join(root, filepath.FromSlash(coverRel))); err != nil || !bytes.Equal(got, legacyBytes) {
			t.Errorf("%s (from %s) = %q, %v; want legacy root cover untouched", coverRel, path, got, err)
		}
	}
	if len(*trash) != 2 {
		t.Errorf("trash received %v, want only the two deleted note files", *trash)
	}
	for _, p := range *trash {
		if strings.Contains(filepath.ToSlash(p), library.LegacyCoversDir+"/") {
			t.Errorf("trash received legacy cover %q", p)
		}
	}
}
