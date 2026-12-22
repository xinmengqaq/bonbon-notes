package service

import (
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"
)

func inspectFolderOf(t *testing.T, s *Service, path string) InspectFolderData {
	t.Helper()
	res := s.InspectFolder(InspectFolderInput{Path: path, Gen: genOf(s)})
	if !res.OK || res.Op != "" {
		t.Fatalf("InspectFolder(%q) = %+v, want ok", path, res)
	}
	data, ok := res.Data.(InspectFolderData)
	if !ok {
		t.Fatalf("InspectFolder(%q) data = %T, want InspectFolderData", path, res.Data)
	}
	return data
}

func TestInspectFolderCountsContentsAndFingerprint(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "工作/一.md", "---\nid: a1\n---\n一\n")
	writeNote(t, root, "工作/二.md", "---\nid: b2\n---\n二\n")
	writeNote(t, root, "工作/子目录/深层/备注.md", "---\nid: c3\n---\n备注\n")
	if err := writeBytes(filepath.Join(root, "工作", "图片.png"), []byte("png-bytes"), 0o666); err != nil {
		t.Fatal(err)
	}
	if err := writeBytes(filepath.Join(root, "工作", "子目录", "说明.txt"), []byte("txt"), 0o666); err != nil {
		t.Fatal(err)
	}
	mkdirIn(t, root, "工作/空子目录", "空文件夹", "只有夹/甲/乙", "只有其他")
	writeNote(t, root, "只有其他/数据.bin", "not markdown")

	s := startWith(t, root)
	data := inspectFolderOf(t, s, "工作")
	if data.Notes != 3 || data.OtherFiles != 2 || data.Subfolders != 3 {
		t.Fatalf("InspectFolder(工作) counts = notes %d other %d subfolders %d, want 3/2/3", data.Notes, data.OtherFiles, data.Subfolders)
	}
	if data.Fingerprint == "" {
		t.Fatal("InspectFolder(工作) fingerprint is empty")
	}
	again := inspectFolderOf(t, s, "工作")
	if again != data {
		t.Fatalf("InspectFolder(工作) not stable: %+v vs %+v", again, data)
	}

	for _, tc := range []struct {
		path                     string
		notes, other, subfolders int
	}{
		{"空文件夹", 0, 0, 0},
		{"只有夹", 0, 0, 2},
		{"只有其他", 0, 1, 0},
	} {
		got := inspectFolderOf(t, s, tc.path)
		if got.Notes != tc.notes || got.OtherFiles != tc.other || got.Subfolders != tc.subfolders {
			t.Errorf("InspectFolder(%q) = %d/%d/%d, want %d/%d/%d", tc.path, got.Notes, got.OtherFiles, got.Subfolders, tc.notes, tc.other, tc.subfolders)
		}
		if got.Fingerprint == "" {
			t.Errorf("InspectFolder(%q) fingerprint is empty", tc.path)
		}
	}

	// 内容同大小改写、增删文件与目录、改名都要让确认指纹变化。
	noteFull := filepath.Join(root, "工作", "一.md")
	info, err := os.Stat(noteFull)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(noteFull, []byte("---\nid: a1\n---\n二\n"), 0o666); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(noteFull, info.ModTime(), info.ModTime()); err != nil {
		t.Fatal(err)
	}
	changedContent := inspectFolderOf(t, s, "工作")
	if changedContent.Fingerprint == data.Fingerprint {
		t.Error("fingerprint did not change for same-size same-time content change")
	}
	if err := os.WriteFile(noteFull, []byte("---\nid: a1\n---\n一\n"), 0o666); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(noteFull, info.ModTime(), info.ModTime()); err != nil {
		t.Fatal(err)
	}
	if restoredMeta := inspectFolderOf(t, s, "工作"); restoredMeta.Fingerprint != data.Fingerprint {
		t.Error("fingerprint changed after restoring original bytes and mtime")
	}

	mkdirIn(t, root, "工作/新空夹")
	if got := inspectFolderOf(t, s, "工作").Fingerprint; got == data.Fingerprint {
		t.Error("fingerprint did not change after adding an empty subfolder")
	}

	// 同路径目录被外部删除后换成内容相同的新目录，目录对象身份不同，指纹也应变化。
	mkdirIn(t, root, "替换")
	writeNote(t, root, "替换/内容.md", "---\nid: z9\n---\n一样\n")
	first := inspectFolderOf(t, s, "替换")
	if err := os.Rename(filepath.Join(root, "替换"), filepath.Join(root, "替换旧")); err != nil {
		t.Fatal(err)
	}
	mkdirIn(t, root, "替换")
	writeNote(t, root, "替换/内容.md", "---\nid: z9\n---\n一样\n")
	if err := os.Chtimes(filepath.Join(root, "替换", "内容.md"), firstTime(t, filepath.Join(root, "替换旧", "内容.md")), firstTime(t, filepath.Join(root, "替换旧", "内容.md"))); err != nil {
		t.Fatal(err)
	}
	if got := inspectFolderOf(t, s, "替换").Fingerprint; got == first.Fingerprint {
		t.Error("fingerprint did not change after the folder was replaced at the same path")
	}
}

func firstTime(t *testing.T, path string) time.Time {
	t.Helper()
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	return info.ModTime()
}

func TestInspectFolderRejectsInvalidTargetsAndStaleGen(t *testing.T) {
	t.Run("no root and stale gen", func(t *testing.T) {
		s := New(t.TempDir())
		res := s.InspectFolder(InspectFolderInput{Path: "工作", Gen: 1})
		if res.OK || res.Code != 1001 || res.Op != "InspectFolder" {
			t.Fatalf("InspectFolder without root = %+v, want 1001", res)
		}
		root := t.TempDir()
		mkdirIn(t, root, "工作")
		s2 := startWith(t, root)
		gen := genOf(s2)
		for _, stale := range []uint64{0, gen + 1} {
			res := s2.InspectFolder(InspectFolderInput{Path: "工作", Gen: stale})
			if res.OK || res.Code != 1001 || res.Op != "InspectFolder" {
				t.Errorf("InspectFolder(gen=%d) = %+v, want 1001", stale, res)
			}
		}
	})

	t.Run("bad paths", func(t *testing.T) {
		base := t.TempDir()
		root := filepath.Join(base, "工作")
		mkdirIn(t, root, "子目录", ".bonbon-notes", "covers")
		writeNote(t, base, "外部/外.md", "---\nid: out\n---\n外\n")
		writeNote(t, root, "单篇.md", "---\nid: one\n---\n一\n")
		s := startWith(t, root)
		gen := genOf(s)
		for name, rel := range map[string]string{
			"empty":            "",
			"root dot":         ".",
			"root normalized":  "子目录/..",
			"missing":          "不存在",
			"file not folder":  "单篇.md",
			"app dir":          ".bonbon-notes",
			"legacy app dir":   "covers",
			"parent traversal": "../外部",
			"backslash escape": `..\外部`,
		} {
			res := s.InspectFolder(InspectFolderInput{Path: rel, Gen: gen})
			if res.OK || res.Code != 1001 || res.Op != "InspectFolder" {
				t.Errorf("%s: InspectFolder(%q) = %+v, want 1001", name, rel, res)
			}
		}
	})

	t.Run("root replaced by file", func(t *testing.T) {
		root := t.TempDir()
		mkdirIn(t, root, "工作")
		s := startWith(t, root)
		if err := os.RemoveAll(root); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(root, []byte("not a dir"), 0o666); err != nil {
			t.Fatal(err)
		}
		res := s.InspectFolder(InspectFolderInput{Path: "工作", Gen: genOf(s)})
		if res.OK || res.Code != 2003 || res.Op != "InspectFolder" {
			t.Errorf("InspectFolder(root is file) = %+v, want 2003", res)
		}
	})
}

func TestInspectFolderRejectsLinksAndUnreadableContents(t *testing.T) {
	root := t.TempDir()
	outside := t.TempDir()
	mkdirIn(t, root, "工作", "空")
	writeNote(t, outside, "外.md", "---\nid: out\n---\n外\n")
	s := startWith(t, root)
	gen := genOf(s)

	junction := filepath.Join(root, "工作", "逃逸")
	if err := exec.Command("cmd", "/c", "mklink", "/J", junction, outside).Run(); err != nil {
		t.Skipf("cannot create junction: %v", err)
	}
	t.Cleanup(func() { _ = os.Remove(junction) })
	res := s.InspectFolder(InspectFolderInput{Path: "工作", Gen: gen})
	if res.OK || res.Code != 1006 || res.Op != "InspectFolder" || res.Detail != "工作" {
		t.Fatalf("InspectFolder(folder with junction) = %+v, want 1006 detail 工作", res)
	}
	if _, err := os.Stat(junction); err != nil {
		t.Errorf("inspection touched junction target: %v", err)
	}

	targetLink := filepath.Join(root, "目录入口")
	if err := exec.Command("cmd", "/c", "mklink", "/J", targetLink, filepath.Join(root, "空")).Run(); err != nil {
		t.Skipf("cannot create target junction: %v", err)
	}
	t.Cleanup(func() { _ = os.Remove(targetLink) })
	res = s.InspectFolder(InspectFolderInput{Path: "目录入口", Gen: gen})
	if res.OK || res.Code != 1006 || res.Op != "InspectFolder" || res.Detail != "目录入口" {
		t.Fatalf("InspectFolder(junction target) = %+v, want 1006 detail 目录入口", res)
	}

	// 内部普通文件被独占锁住时无法打开核验，整夹返回 1006；解锁后恢复可检查。
	locked := filepath.Join(root, "工作", "锁住.txt")
	if err := os.WriteFile(locked, []byte("locked"), 0o666); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(junction); err != nil {
		t.Fatal(err)
	}
	unlock := lockFileExclusive(t, locked)
	res = s.InspectFolder(InspectFolderInput{Path: "工作", Gen: gen})
	if res.OK || res.Code != 1006 || res.Op != "InspectFolder" || res.Detail != "工作" {
		unlock()
		t.Fatalf("InspectFolder(folder with locked file) = %+v, want 1006 detail 工作", res)
	}
	unlock()
	if got := inspectFolderOf(t, s, "工作"); got.OtherFiles != 1 {
		t.Errorf("InspectFolder after unlock = %+v, want 1 other file", got)
	}
}
