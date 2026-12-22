package service

import (
	json "encoding/json/v2"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"

	"tangzhi/internal/library"
	"tangzhi/internal/note"
)

func stubShowInFolder(t *testing.T) *string {
	t.Helper()
	old := showInFolder
	t.Cleanup(func() { showInFolder = old })
	var shown string
	showInFolder = func(p string) { shown = p }
	return &shown
}

func stubOpenInstaller(t *testing.T, fn func(string) error) {
	t.Helper()
	old := openInstaller
	t.Cleanup(func() { openInstaller = old })
	openInstaller = fn
}

func TestRevealItemLocatesNoteAndFolder(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "工作/会议/周一.md", "---\nid: 7f3a2c\n---\n正文\n")
	if err := os.MkdirAll(filepath.Join(root, "空文件夹"), 0o755); err != nil {
		t.Fatal(err)
	}
	s := startWith(t, root)
	shown := stubShowInFolder(t)

	for _, rel := range []string{"工作/会议/周一.md", "工作", "工作/会议", "空文件夹"} {
		*shown = ""
		res := s.RevealItem(RevealItemInput{Path: rel, Gen: genOf(s)})
		if !res.OK || res.Data != nil {
			t.Fatalf("RevealItem(%q) = %+v, want ok with no data", rel, res)
		}
		want := filepath.Join(root, filepath.FromSlash(rel))
		if *shown != want {
			t.Errorf("RevealItem(%q) showed %q, want %q", rel, *shown, want)
		}
	}
}

func TestRevealItemRejectsMissingRootAndStaleGeneration(t *testing.T) {
	t.Run("no root", func(t *testing.T) {
		s := New(t.TempDir())
		shown := stubShowInFolder(t)
		res := s.RevealItem(RevealItemInput{Path: "笔记.md", Gen: 1})
		if res.OK || res.Code != 1001 || *shown != "" {
			t.Fatalf("RevealItem() without root = %+v, shown %q; want 1001 and no call", res, *shown)
		}
	})

	t.Run("missing or mismatched gen", func(t *testing.T) {
		root := t.TempDir()
		writeNote(t, root, "笔记.md", "---\nid: 7f3a2c\n---\n正文\n")
		s := startWith(t, root)
		shown := stubShowInFolder(t)
		gen := genOf(s)
		for _, stale := range []uint64{0, gen + 1} {
			*shown = ""
			res := s.RevealItem(RevealItemInput{Path: "笔记.md", Gen: stale})
			if res.OK || res.Code != 1001 || *shown != "" {
				t.Fatalf("RevealItem(gen=%d) = %+v, shown %q; want 1001 and no call", stale, res, *shown)
			}
		}
	})

	t.Run("old library gen after root switch", func(t *testing.T) {
		root := t.TempDir()
		writeNote(t, root, "笔记.md", "---\nid: 7f3a2c\n---\n正文\n")
		s := startWith(t, root)
		shown := stubShowInFolder(t)
		oldGen := genOf(s)
		s.setRoot(root)
		res := s.RevealItem(RevealItemInput{Path: "笔记.md", Gen: oldGen})
		if res.OK || res.Code != 1001 || *shown != "" {
			t.Fatalf("RevealItem(old gen) = %+v, shown %q; want 1001 and no call", res, *shown)
		}
	})
}

func TestRevealItemRejectsPathsOutsideRoot(t *testing.T) {
	base := t.TempDir()
	root := filepath.Join(base, "工作")
	if err := os.MkdirAll(root, 0o755); err != nil {
		t.Fatal(err)
	}
	writeNote(t, base, "工作备份/外部.md", "---\nid: 8a4b5c\n---\n外部\n")
	writeNote(t, root, "工作备份/内部.md", "---\nid: 9b5c6d\n---\n内部\n")
	writeNote(t, root, "笔记.md", "---\nid: 7f3a2c\n---\n正文\n")
	s := startWith(t, root)
	shown := stubShowInFolder(t)
	gen := genOf(s)

	for name, rel := range map[string]string{
		"missing":             "没有.md",
		"parent traversal":    "../工作备份/外部.md",
		"backslash traversal": `..\工作备份\外部.md`,
		"absolute":            filepath.Join(base, "工作备份", "外部.md"),
		"root itself":         ".",
		"root dot slash":      "./",
		"root backslash dot":  `.\`,
		"normalized root":     "工作备份/..",
		"deep normalized":     "工作备份/../..",
		"missing parent up":   "不存在的目录/..",
		"empty":               "",
		"deep traversal":      "工作备份/../../工作备份/外部.md",
	} {
		*shown = ""
		res := s.RevealItem(RevealItemInput{Path: rel, Gen: gen})
		if res.OK || res.Code != 1001 || *shown != "" {
			t.Errorf("%s: RevealItem(%q) = %+v, shown %q; want 1001 and no call", name, rel, res, *shown)
		}
	}

	// 前缀相似的目录是正常子目录，不能被当成越界，也不能被当成父目录的一部分。
	res := s.RevealItem(RevealItemInput{Path: "工作备份/内部.md", Gen: gen})
	if !res.OK {
		t.Fatalf("RevealItem(similar prefix dir) = %+v, want ok", res)
	}
	want := filepath.Join(root, "工作备份", "内部.md")
	if *shown != want {
		t.Errorf("RevealItem(similar prefix dir) showed %q, want %q", *shown, want)
	}
}

func TestRevealItemRejectsJunctionEscape(t *testing.T) {
	root := t.TempDir()
	outside := t.TempDir()
	writeNote(t, outside, "外部.md", "---\nid: 8a4b5c\n---\n外部\n")
	link := filepath.Join(root, "逃逸")
	if err := exec.Command("cmd", "/c", "mklink", "/J", link, outside).Run(); err != nil {
		t.Skipf("cannot create junction: %v", err)
	}
	t.Cleanup(func() { _ = os.Remove(link) })
	s := startWith(t, root)
	shown := stubShowInFolder(t)

	rel := "逃逸/外部.md"
	res := s.RevealItem(RevealItemInput{Path: rel, Gen: genOf(s)})
	if res.OK || res.Code != 1001 || *shown != "" {
		t.Errorf("RevealItem(%q) = %+v, shown %q; want 1001 and no call", rel, res, *shown)
	}
}

func TestFoldersRejectRootReplacedByFile(t *testing.T) {
	root := t.TempDir()
	s := startWith(t, root)
	shown := stubShowInFolder(t)
	var opened []string
	stubOpenInstaller(t, func(p string) error {
		opened = append(opened, p)
		return nil
	})
	if err := os.RemoveAll(root); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(root, []byte("not a dir"), 0o666); err != nil {
		t.Fatal(err)
	}
	gen := genOf(s)

	res := s.RevealItem(RevealItemInput{Path: "笔记.md", Gen: gen})
	if res.OK || res.Code != 2003 || *shown != "" {
		t.Errorf("RevealItem(root is file) = %+v, shown %q; want 2003 and no call", res, *shown)
	}
	res = s.OpenWorkspaceFolder(OpenWorkspaceFolderInput{Gen: gen})
	if res.OK || res.Code != 2003 || len(opened) != 0 {
		t.Errorf("OpenWorkspaceFolder(root is file) = %+v, opened %v; want 2003 and no call", res, opened)
	}
}

func TestOpenWorkspaceFolderOpensCurrentRoot(t *testing.T) {
	root := t.TempDir()
	s := startWith(t, root)
	var opened []string
	stubOpenInstaller(t, func(p string) error {
		opened = append(opened, p)
		return nil
	})

	res := s.OpenWorkspaceFolder(OpenWorkspaceFolderInput{Gen: genOf(s)})
	if !res.OK || res.Data != nil {
		t.Fatalf("OpenWorkspaceFolder() = %+v, want ok with no data", res)
	}
	if len(opened) != 1 || opened[0] != root {
		t.Fatalf("openInstaller calls = %v, want [%s]", opened, root)
	}
}

func TestOpenWorkspaceFolderRejectsMissingRootAndStaleGeneration(t *testing.T) {
	var opened []string
	stubOpenInstaller(t, func(p string) error {
		opened = append(opened, p)
		return nil
	})
	checkRejected := func(t *testing.T, res Result) {
		t.Helper()
		if res.OK || res.Code != 1001 || len(opened) != 0 {
			t.Fatalf("OpenWorkspaceFolder() = %+v, opened %v; want 1001 and no call", res, opened)
		}
	}

	t.Run("no root", func(t *testing.T) {
		s := New(t.TempDir())
		checkRejected(t, s.OpenWorkspaceFolder(OpenWorkspaceFolderInput{Gen: 1}))
	})

	t.Run("missing or mismatched gen", func(t *testing.T) {
		root := t.TempDir()
		s := startWith(t, root)
		gen := genOf(s)
		checkRejected(t, s.OpenWorkspaceFolder(OpenWorkspaceFolderInput{Gen: 0}))
		checkRejected(t, s.OpenWorkspaceFolder(OpenWorkspaceFolderInput{Gen: gen + 1}))
	})

	t.Run("old library gen after root switch", func(t *testing.T) {
		root := t.TempDir()
		s := startWith(t, root)
		oldGen := genOf(s)
		s.setRoot(root)
		checkRejected(t, s.OpenWorkspaceFolder(OpenWorkspaceFolderInput{Gen: oldGen}))
	})

	t.Run("root missing on disk", func(t *testing.T) {
		root := t.TempDir()
		s := startWith(t, root)
		if err := os.RemoveAll(root); err != nil {
			t.Fatal(err)
		}
		checkRejected(t, s.OpenWorkspaceFolder(OpenWorkspaceFolderInput{Gen: genOf(s)}))
	})
}

func TestOpenWorkspaceFolderReportsOpenFailure(t *testing.T) {
	root := t.TempDir()
	s := startWith(t, root)
	var opened string
	stubOpenInstaller(t, func(p string) error {
		opened = p
		return errors.New("no shell")
	})

	res := s.OpenWorkspaceFolder(OpenWorkspaceFolderInput{Gen: genOf(s)})
	if res.OK || res.Code != 9000 || res.Op != "OpenWorkspaceFolder" || res.Detail != "" {
		t.Fatalf("OpenWorkspaceFolder() = %+v, want 9000 with no detail", res)
	}
	if opened != root {
		t.Errorf("openInstaller got %q, want %q", opened, root)
	}
}

func mkdirIn(t *testing.T, root string, rels ...string) {
	t.Helper()
	for _, rel := range rels {
		if err := os.MkdirAll(filepath.Join(root, filepath.FromSlash(rel)), 0o755); err != nil {
			t.Fatal(err)
		}
	}
}

func createFolderOf(s *Service, parent, name string) CreateFolderInput {
	return CreateFolderInput{Parent: parent, Name: name, Gen: genOf(s)}
}

func TestListFoldersReturnsTrustedRootRelativeDirs(t *testing.T) {
	root := t.TempDir()
	mkdirIn(t, root,
		"工作/会议", "学习", "空文件夹", "archive/media",
		"covers/旧封面", ".bonbon-notes/media/2026", ".journal/旧账本",
	)
	writeNote(t, root, "工作/周一.md", "---\nid: a1\n---\n周一\n")
	s := startWith(t, root)

	res := s.ListFolders(ListFoldersInput{Gen: genOf(s)})
	if !res.OK || res.Op != "" {
		t.Fatalf("ListFolders() = %+v, want ok", res)
	}
	data, isData := res.Data.(ListFoldersData)
	if !isData {
		t.Fatalf("data = %T, want ListFoldersData", res.Data)
	}
	want := []string{"archive", "archive/media", "学习", "工作", "工作/会议", "空文件夹"}
	if !slices.Equal(data.Dirs, want) {
		t.Errorf("dirs = %v, want %v", data.Dirs, want)
	}
	b, err := json.Marshal(res, wire)
	if err != nil {
		t.Fatal(err)
	}
	wantWire := `{"ok":true,"data":{"dirs":["archive","archive/media","学习","工作","工作/会议","空文件夹"]}}`
	if string(b) != wantWire {
		t.Errorf("wire = %s, want %s", b, wantWire)
	}
}

func TestListFoldersReturnsEmptyListWhenOnlyAppDirsExist(t *testing.T) {
	root := t.TempDir()
	s := startWith(t, root)
	res := s.ListFolders(ListFoldersInput{Gen: genOf(s)})
	if !res.OK {
		t.Fatalf("ListFolders() = %+v, want ok", res)
	}
	data, isData := res.Data.(ListFoldersData)
	if !isData || data.Dirs == nil || len(data.Dirs) != 0 {
		t.Fatalf("dirs = %#v, want an empty non-nil list", res.Data)
	}
	b, err := json.Marshal(res, wire)
	if err != nil {
		t.Fatal(err)
	}
	if string(b) != `{"ok":true,"data":{"dirs":[]}}` {
		t.Errorf("wire = %s, want empty dirs list", b)
	}
}

func TestListFoldersRejectsMissingRootAndStaleGeneration(t *testing.T) {
	t.Run("no root", func(t *testing.T) {
		s := New(t.TempDir())
		res := s.ListFolders(ListFoldersInput{Gen: 1})
		if res.OK || res.Code != 1001 || res.Op != "ListFolders" {
			t.Fatalf("ListFolders() without root = %+v, want 1001", res)
		}
	})

	t.Run("missing or mismatched gen", func(t *testing.T) {
		s := startWith(t, t.TempDir())
		gen := genOf(s)
		for _, stale := range []uint64{0, gen + 1} {
			res := s.ListFolders(ListFoldersInput{Gen: stale})
			if res.OK || res.Code != 1001 || res.Op != "ListFolders" {
				t.Fatalf("ListFolders(gen=%d) = %+v, want 1001", stale, res)
			}
		}
	})

	t.Run("old library gen after root switch", func(t *testing.T) {
		root := t.TempDir()
		mkdirIn(t, root, "工作")
		s := startWith(t, root)
		oldGen := genOf(s)
		s.setRoot(root)
		res := s.ListFolders(ListFoldersInput{Gen: oldGen})
		if res.OK || res.Code != 1001 || res.Op != "ListFolders" {
			t.Fatalf("ListFolders(old gen) = %+v, want 1001", res)
		}
	})

	t.Run("root missing on disk", func(t *testing.T) {
		root := t.TempDir()
		s := startWith(t, root)
		if err := os.RemoveAll(root); err != nil {
			t.Fatal(err)
		}
		res := s.ListFolders(ListFoldersInput{Gen: genOf(s)})
		if res.OK || res.Code != 1001 || res.Op != "ListFolders" {
			t.Fatalf("ListFolders(root missing) = %+v, want 1001", res)
		}
	})

	t.Run("root replaced by file", func(t *testing.T) {
		root := t.TempDir()
		s := startWith(t, root)
		if err := os.RemoveAll(root); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(root, []byte("not a dir"), 0o666); err != nil {
			t.Fatal(err)
		}
		res := s.ListFolders(ListFoldersInput{Gen: genOf(s)})
		if res.OK || res.Code != 2003 || res.Op != "ListFolders" {
			t.Fatalf("ListFolders(root is file) = %+v, want 2003", res)
		}
	})
}

func TestCreateFolderCreatesInRootAndNestedDirs(t *testing.T) {
	root := t.TempDir()
	mkdirIn(t, root, "工作")
	s := startWith(t, root)

	res := s.CreateFolder(createFolderOf(s, "", "学习"))
	if !res.OK || res.Op != "" {
		t.Fatalf("CreateFolder(root) = %+v, want ok", res)
	}
	data, isData := res.Data.(CreateFolderData)
	if !isData || data.Path != "学习" {
		t.Fatalf("data = %#v, want CreatedFolder path 学习", res.Data)
	}
	if info, err := os.Stat(filepath.Join(root, "学习")); err != nil || !info.IsDir() {
		t.Fatalf("学习 folder missing: %v, %v", info, err)
	}
	b, err := json.Marshal(res, wire)
	if err != nil {
		t.Fatal(err)
	}
	if string(b) != `{"ok":true,"data":{"path":"学习"}}` {
		t.Errorf("wire = %s, want path 学习", b)
	}

	// 父目录用 "." 与反斜杠写法都按库根/子目录解析。
	for _, tc := range []struct {
		parent, name, want string
	}{
		{".", "根下", "根下"},
		{"工作", "会议", "工作/会议"},
		{`工作`, "  专题:一?  ", "工作/专题-一-"},
		{"", "con", "con-"},
		{"", "COM1", "COM1-"},
	} {
		res := s.CreateFolder(createFolderOf(s, tc.parent, tc.name))
		if !res.OK {
			t.Fatalf("CreateFolder(%q, %q) = %+v, want ok", tc.parent, tc.name, res)
		}
		got := res.Data.(CreateFolderData).Path
		if got != tc.want {
			t.Errorf("CreateFolder(%q, %q) path = %q, want %q", tc.parent, tc.name, got, tc.want)
		}
		if info, err := os.Stat(filepath.Join(root, filepath.FromSlash(got))); err != nil || !info.IsDir() {
			t.Errorf("created folder %q missing: %v, %v", got, info, err)
		}
	}
	// 新建空文件夹不会写进笔记索引。
	if paths := noteFiles(t, root); len(paths) != 0 {
		t.Errorf("CreateFolder wrote note files: %v", paths)
	}
}

func TestCreateFolderRejectsTakenNamesAndReservedAppDirs(t *testing.T) {
	root := t.TempDir()
	mkdirIn(t, root, "工作", "Album")
	writeNote(t, root, "备注", "没有扩展名的文件")
	writeNote(t, root, "工作/冲突", "同名文件")
	s := startWith(t, root)

	for _, tc := range []struct {
		parent, name, wantDetail string
	}{
		{"", "工作", "工作"},
		{"", "album", "album"},
		{"工作", "冲突", "工作/冲突"},
		{"", ".bonbon-notes", ".bonbon-notes"},
		{"", ".staged", ".staged"},
		{"", "covers", "covers"},
	} {
		before := readDirs(t, root)
		res := s.CreateFolder(createFolderOf(s, tc.parent, tc.name))
		if res.OK || res.Code != 1005 || res.Op != "CreateFolder" || res.Detail != tc.wantDetail {
			t.Errorf("CreateFolder(%q, %q) = %+v, want 1005 with detail %q", tc.parent, tc.name, res, tc.wantDetail)
		}
		if after := readDirs(t, root); !slices.Equal(before, after) {
			t.Errorf("CreateFolder(%q, %q) changed dirs: %v -> %v", tc.parent, tc.name, before, after)
		}
	}
	if got := readFile(t, filepath.Join(root, "工作", "冲突")); got != "同名文件" {
		t.Errorf("existing same-name file changed: %q", got)
	}
	// 嵌套同名目录归用户：在用户目录里可以叫 .staged。
	res := s.CreateFolder(createFolderOf(s, "工作", ".staged"))
	if !res.OK || res.Data.(CreateFolderData).Path != "工作/.staged" {
		t.Fatalf("CreateFolder nested app-like name = %+v, want ok", res)
	}
}

func TestCreateFolderRejectsBadNamesWithoutCreating(t *testing.T) {
	root := t.TempDir()
	s := startWith(t, root)
	before := readDirs(t, root)
	long := strings.Repeat("字", note.MaxTitleLen+1)

	for _, tc := range []struct {
		name   string
		code   int
		detail string
	}{
		{"", 1002, ""},
		{"   ", 1002, ""},
		{".", 1002, ""},
		{"..", 1002, ""},
		{long, 1003, "80"},
	} {
		res := s.CreateFolder(createFolderOf(s, "", tc.name))
		if res.OK || res.Code != tc.code || res.Op != "CreateFolder" || res.Detail != tc.detail {
			t.Errorf("CreateFolder(%q) = %+v, want %d with detail %q", tc.name, res, tc.code, tc.detail)
		}
	}
	if after := readDirs(t, root); !slices.Equal(before, after) {
		t.Errorf("rejected names created dirs: %v -> %v", before, after)
	}
}

func TestCreateFolderRejectsBadParentsAndStaleGeneration(t *testing.T) {
	t.Run("parent missing, file or outside root", func(t *testing.T) {
		base := t.TempDir()
		root := filepath.Join(base, "工作")
		if err := os.MkdirAll(root, 0o755); err != nil {
			t.Fatal(err)
		}
		writeNote(t, root, "文件", "文件占位")
		outside := filepath.Join(base, "外部")
		mkdirIn(t, base, "外部")
		s := startWith(t, root)
		before := readDirs(t, root)

		for name, parent := range map[string]string{
			"missing parent": "没有",
			"parent is file": "文件",
			"traversal":      "../外部",
			"backslash":      `..\外部`,
			"absolute":       outside,
			"deep traversal": "文件/../../外部",
			"drive-relative": "C:/外部",
		} {
			res := s.CreateFolder(createFolderOf(s, parent, "新目录"))
			if res.OK || res.Code != 1001 || res.Op != "CreateFolder" {
				t.Errorf("%s: CreateFolder(parent=%q) = %+v, want 1001", name, parent, res)
			}
		}
		if after := readDirs(t, root); !slices.Equal(before, after) {
			t.Errorf("bad parents changed root dirs: %v -> %v", before, after)
		}
		if _, err := os.Stat(filepath.Join(outside, "新目录")); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("CreateFolder wrote outside the root: %v", err)
		}
	})

	t.Run("parent is app dir or aliases an app dir", func(t *testing.T) {
		root := t.TempDir()
		mkdirIn(t, root, "covers", "工作")
		s := startWith(t, root)
		link := filepath.Join(root, "入口")
		hasLink := exec.Command("cmd", "/c", "mklink", "/J", link, filepath.Join(root, library.AppDir)).Run() == nil
		if hasLink {
			t.Cleanup(func() { _ = os.Remove(link) })
		}
		for name, parent := range map[string]string{
			"app dir":         library.AppDir,
			"app subdir":      library.CoversDir,
			"legacy covers":   "covers",
			"legacy media":    "media",
			"uppercase app":   strings.ToUpper(library.AppDir),
			"alias to app":    "入口",
			"alias app child": "入口/covers",
		} {
			if strings.HasPrefix(parent, "入口") && !hasLink {
				continue
			}
			res := s.CreateFolder(createFolderOf(s, parent, "新目录"))
			if res.OK || res.Code != 1001 || res.Op != "CreateFolder" {
				t.Errorf("%s: CreateFolder(parent=%q) = %+v, want 1001", name, parent, res)
			}
		}
		if _, err := os.Stat(filepath.Join(root, "新目录")); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("CreateFolder used an app dir as parent: %v", err)
		}
	})

	t.Run("no root, generation and waiting request", func(t *testing.T) {
		noRoot := New(t.TempDir())
		res := noRoot.CreateFolder(CreateFolderInput{Name: "工作", Gen: 1})
		if res.OK || res.Code != 1001 || res.Op != "CreateFolder" {
			t.Fatalf("CreateFolder() without root = %+v, want 1001", res)
		}

		rootA, rootB := t.TempDir(), t.TempDir()
		s := startWith(t, rootA)
		gen := genOf(s)
		for _, stale := range []uint64{0, gen + 1} {
			res := s.CreateFolder(CreateFolderInput{Parent: "", Name: "工作", Gen: stale})
			if res.OK || res.Code != 1001 || res.Op != "CreateFolder" {
				t.Fatalf("CreateFolder(gen=%d) = %+v, want 1001", stale, res)
			}
		}
		old := createFolderOf(s, "", "旧库")
		s.setRoot(rootB)
		res = s.CreateFolder(old)
		if res.OK || res.Code != 1001 || res.Op != "CreateFolder" {
			t.Fatalf("CreateFolder(old gen) = %+v, want 1001", res)
		}
		if _, err := os.Stat(filepath.Join(rootA, "旧库")); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("old library got a folder: %v", err)
		}

		s2 := startWith(t, rootA)
		in := createFolderOf(s2, "", "等待中")
		res = whileCaptured(t, s2, "CreateFolder:captured", func() Result {
			return s2.CreateFolder(in)
		}, func() { s2.setRoot(rootB) })
		if res.OK || res.Code != 1001 || res.Op != "CreateFolder" {
			t.Fatalf("CreateFolder(waiting) = %+v, want 1001", res)
		}
		if _, err := os.Stat(filepath.Join(rootA, "等待中")); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("stale waiting request created a folder: %v", err)
		}
	})

	t.Run("root replaced by file", func(t *testing.T) {
		root := t.TempDir()
		s := startWith(t, root)
		if err := os.RemoveAll(root); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(root, []byte("not a dir"), 0o666); err != nil {
			t.Fatal(err)
		}
		res := s.CreateFolder(createFolderOf(s, "", "工作"))
		if res.OK || res.Code != 2003 || res.Op != "CreateFolder" {
			t.Fatalf("CreateFolder(root is file) = %+v, want 2003", res)
		}
	})

	t.Run("external same name appears before mkdir", func(t *testing.T) {
		root := t.TempDir()
		s := startWith(t, root)
		fired := installSync(t, "CreateFolder:before-mkdir", func() {
			if err := os.Mkdir(filepath.Join(root, "会议"), 0o755); err != nil {
				t.Fatal(err)
			}
		})
		res := s.CreateFolder(createFolderOf(s, "", "会议"))
		if res.OK || res.Code != 1005 || res.Op != "CreateFolder" || res.Detail != "会议" {
			t.Fatalf("CreateFolder(race) = %+v, want 1005 with detail 会议", res)
		}
		if !*fired {
			t.Fatal("sync point CreateFolder:before-mkdir was not hit")
		}
		if info, err := os.Stat(filepath.Join(root, "会议")); err != nil || !info.IsDir() {
			t.Errorf("external folder was touched: %v, %v", info, err)
		}
	})

	t.Run("parent removed before mkdir", func(t *testing.T) {
		root := t.TempDir()
		mkdirIn(t, root, "临时")
		s := startWith(t, root)
		fired := installSync(t, "CreateFolder:before-mkdir", func() {
			if err := os.RemoveAll(filepath.Join(root, "临时")); err != nil {
				t.Fatal(err)
			}
		})
		res := s.CreateFolder(createFolderOf(s, "临时", "新目录"))
		if res.OK || res.Code != 1001 || res.Op != "CreateFolder" {
			t.Fatalf("CreateFolder(parent vanished) = %+v, want 1001", res)
		}
		if !*fired {
			t.Fatal("sync point CreateFolder:before-mkdir was not hit")
		}
		if _, err := os.Stat(filepath.Join(root, "临时")); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("removed parent came back: %v", err)
		}
	})
}

func readDirs(t *testing.T, root string) []string {
	t.Helper()
	dirs, err := library.Dirs(root)
	if err != nil {
		t.Fatal(err)
	}
	return dirs
}

func TestRevealItemRejectsAppPathsAndAliases(t *testing.T) {
	root := t.TempDir()
	mkdirIn(t, root, "covers", "archive/media")
	writeNote(t, root, "covers/旧.png", "x")
	writeNote(t, root, ".bonbon-notes/covers/封面.png", "x")
	writeNote(t, root, "archive/media/笔记.md", "---\nid: a1\n---\n正文\n")
	s := startWith(t, root)
	shown := stubShowInFolder(t)

	for _, rel := range []string{
		"covers", "covers/旧.png", ".bonbon-notes", ".bonbon-notes/covers",
		".bonbon-notes/covers/封面.png", ".BONBON-NOTES",
	} {
		*shown = ""
		res := s.RevealItem(RevealItemInput{Path: rel, Gen: genOf(s)})
		if res.OK || res.Code != 1001 || res.Op != "RevealItem" || *shown != "" {
			t.Errorf("RevealItem(%q) = %+v, shown %q; want 1001 and no call", rel, res, *shown)
		}
	}

	// 嵌套同名目录归用户，仍然可以定位。
	res := s.RevealItem(RevealItemInput{Path: "archive/media/笔记.md", Gen: genOf(s)})
	if !res.OK {
		t.Fatalf("RevealItem(nested media) = %+v, want ok", res)
	}
	if want := filepath.Join(root, "archive", "media", "笔记.md"); *shown != want {
		t.Errorf("RevealItem(nested media) showed %q, want %q", *shown, want)
	}

	link := filepath.Join(root, "入口")
	if err := exec.Command("cmd", "/c", "mklink", "/J", link, filepath.Join(root, library.AppDir)).Run(); err != nil {
		t.Skipf("cannot create junction: %v", err)
	}
	t.Cleanup(func() { _ = os.Remove(link) })
	for _, rel := range []string{"入口", `入口\covers`, "入口/covers/封面.png"} {
		*shown = ""
		res := s.RevealItem(RevealItemInput{Path: rel, Gen: genOf(s)})
		if res.OK || res.Code != 1001 || *shown != "" {
			t.Errorf("RevealItem(alias %q) = %+v, shown %q; want 1001 and no call", rel, res, *shown)
		}
	}
}

func TestCreateFolderAndCreateInUseDiskCasingForParent(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("Windows 文件系统大小写不敏感")
	}
	root := t.TempDir()
	mkdirIn(t, root, "Work")
	s := startWith(t, root)

	res := s.CreateFolder(createFolderOf(s, "work", "Sub"))
	if !res.OK {
		t.Fatalf("CreateFolder(work/Sub) = %+v, want ok", res)
	}
	if got := res.Data.(CreateFolderData).Path; got != "Work/Sub" {
		t.Errorf("CreateFolder path = %q, want disk casing Work/Sub", got)
	}
	if info, err := os.Stat(filepath.Join(root, "Work", "Sub")); err != nil || !info.IsDir() {
		t.Fatalf("Work/Sub missing: %v, %v", info, err)
	}

	title := "Note"
	res = s.CreateIn(CreateInInput{Dir: "work", Title: &title, Gen: genOf(s)})
	if !res.OK {
		t.Fatalf("CreateIn(work) = %+v, want ok", res)
	}
	n := res.Data.(note.Note)
	if n.Path != "Work/Note.md" {
		t.Errorf("CreateIn path = %q, want disk casing Work/Note.md", n.Path)
	}
	// 返回路径必须与索引和 List 一致，后续保存才能精确匹配目标。
	if saved := s.SaveBody(saveOf(s, n, "正文\n")); !saved.OK {
		t.Fatalf("SaveBody() after case-folded CreateIn() = %+v", saved)
	}
	if got := listPaths(listed(t, s)); !slices.Equal(got, []string{"Work/Note.md"}) {
		t.Errorf("List paths = %v, want [Work/Note.md]", got)
	}

	nestedTitle := "Nested"
	res = s.CreateIn(CreateInInput{Dir: "WORK/SUB", Title: &nestedTitle, Gen: genOf(s)})
	if !res.OK {
		t.Fatalf("CreateIn(WORK/SUB) = %+v, want ok", res)
	}
	if got := res.Data.(note.Note).Path; got != "Work/Sub/Nested.md" {
		t.Errorf("nested CreateIn path = %q, want Work/Sub/Nested.md", got)
	}

	res = s.ListFolders(ListFoldersInput{Gen: genOf(s)})
	if !res.OK {
		t.Fatalf("ListFolders() = %+v, want ok", res)
	}
	if got := res.Data.(ListFoldersData).Dirs; !slices.Equal(got, []string{"Work", "Work/Sub"}) {
		t.Errorf("folders = %v, want [Work Work/Sub]", got)
	}
}

func TestLibraryUnderJunctionAncestorSupportsFoldersAndReveal(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("Windows 目录联调用例")
	}
	base := t.TempDir()
	realDir := filepath.Join(base, "real")
	libReal := filepath.Join(realDir, "lib")
	mkdirIn(t, libReal, "工作")
	jparent := filepath.Join(base, "jparent")
	if err := exec.Command("cmd", "/c", "mklink", "/J", jparent, realDir).Run(); err != nil {
		t.Skipf("cannot create junction: %v", err)
	}
	t.Cleanup(func() { _ = os.Remove(jparent) })
	root := filepath.Join(jparent, "lib")
	s := startWith(t, root)
	shown := stubShowInFolder(t)

	res := s.ListFolders(ListFoldersInput{Gen: genOf(s)})
	if !res.OK {
		t.Fatalf("ListFolders() under junction ancestor = %+v, want ok", res)
	}
	if got := res.Data.(ListFoldersData).Dirs; !slices.Equal(got, []string{"工作"}) {
		t.Errorf("folders = %v, want [工作]", got)
	}

	res = s.CreateFolder(createFolderOf(s, "工作", "会议"))
	if !res.OK {
		t.Fatalf("CreateFolder() under junction ancestor = %+v, want ok", res)
	}
	if got := res.Data.(CreateFolderData).Path; got != "工作/会议" {
		t.Errorf("folder path = %q, want 工作/会议", got)
	}
	if info, err := os.Stat(filepath.Join(libReal, "工作", "会议")); err != nil || !info.IsDir() {
		t.Fatalf("created folder missing under real root: %v, %v", info, err)
	}

	title := "会议记录"
	res = s.CreateIn(CreateInInput{Dir: "工作/会议", Title: &title, Gen: genOf(s)})
	if !res.OK {
		t.Fatalf("CreateIn() under junction ancestor = %+v, want ok", res)
	}
	n := res.Data.(note.Note)
	if n.Path != "工作/会议/会议记录.md" {
		t.Errorf("note path = %q, want 工作/会议/会议记录.md", n.Path)
	}
	if _, err := os.Stat(filepath.Join(libReal, filepath.FromSlash(n.Path))); err != nil {
		t.Errorf("note missing under real root: %v", err)
	}
	if got := listPaths(listed(t, s)); !slices.Equal(got, []string{n.Path}) {
		t.Errorf("List paths = %v, want [%s]", got, n.Path)
	}
	if saved := s.SaveBody(saveOf(s, n, "正文\n")); !saved.OK {
		t.Fatalf("SaveBody() under junction ancestor = %+v", saved)
	}

	for _, rel := range []string{"工作/会议", n.Path} {
		*shown = ""
		res := s.RevealItem(RevealItemInput{Path: rel, Gen: genOf(s)})
		if !res.OK {
			t.Errorf("RevealItem(%q) under junction ancestor = %+v, want ok", rel, res)
			continue
		}
		want := filepath.Join(root, filepath.FromSlash(rel))
		if *shown != want {
			t.Errorf("RevealItem(%q) showed %q, want %q", rel, *shown, want)
		}
		if _, err := os.Stat(*shown); err != nil {
			t.Errorf("RevealItem(%q) showed an unreachable path: %v", rel, err)
		}
	}
}

func TestLinkedPathsCheckEveryHopAndRejectCycles(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("Windows 目录联调用例")
	}
	root := t.TempDir()
	mkdirIn(t, root, "工作", "archive/media")
	writeNote(t, root, "archive/media/用户笔记.md", "---\nid: user\n---\n正文\n")
	s := startWith(t, root)
	shown := stubShowInFolder(t)
	addJunction := func(link, target string) {
		t.Helper()
		if err := exec.Command("cmd", "/c", "mklink", "/J", link, target).Run(); err != nil {
			t.Skipf("cannot create junction: %v", err)
		}
		t.Cleanup(func() { _ = os.Remove(link) })
	}

	// 链式目录联接 outer -> middle -> .bonbon-notes：逐跳解析后必须拒绝。
	middle := filepath.Join(root, "middle")
	outer := filepath.Join(root, "outer")
	addJunction(middle, filepath.Join(root, library.AppDir))
	addJunction(outer, middle)

	for _, rel := range []string{"outer", "outer/covers", "middle"} {
		*shown = ""
		res := s.RevealItem(RevealItemInput{Path: rel, Gen: genOf(s)})
		if res.OK || res.Code != 1001 || *shown != "" {
			t.Errorf("RevealItem(chained app link %q) = %+v, shown %q; want 1001 and no call", rel, res, *shown)
		}
	}
	title := "绕过"
	for _, dir := range []string{"outer", "outer/covers", "middle"} {
		if res := s.CreateIn(CreateInInput{Dir: dir, Title: &title, Gen: genOf(s)}); res.OK || res.Code != 1001 {
			t.Errorf("CreateIn(dir=%q) = %+v, want 1001", dir, res)
		}
		if res := s.CreateFolder(createFolderOf(s, dir, "新目录")); res.OK || res.Code != 1001 {
			t.Errorf("CreateFolder(parent=%q) = %+v, want 1001", dir, res)
		}
	}

	// 指向用户目录的目录联接按解析后的规范路径工作；嵌套同名用户目录仍可定位。
	userLink := filepath.Join(root, "用户入口")
	addJunction(userLink, filepath.Join(root, "工作"))
	userTitle := "链接内笔记"
	res := s.CreateIn(CreateInInput{Dir: "用户入口", Title: &userTitle, Gen: genOf(s)})
	if !res.OK {
		t.Fatalf("CreateIn via user junction = %+v, want ok", res)
	}
	if got := res.Data.(note.Note).Path; got != "工作/链接内笔记.md" {
		t.Errorf("CreateIn via user junction path = %q, want 工作/链接内笔记.md", got)
	}
	for _, tc := range []struct{ rel, want string }{
		{"用户入口/链接内笔记.md", "工作/链接内笔记.md"},
		{"archive/media/用户笔记.md", "archive/media/用户笔记.md"},
	} {
		*shown = ""
		res := s.RevealItem(RevealItemInput{Path: tc.rel, Gen: genOf(s)})
		if !res.OK {
			t.Errorf("RevealItem(%q) = %+v, want ok", tc.rel, res)
			continue
		}
		if want := filepath.Join(root, filepath.FromSlash(tc.want)); *shown != want {
			t.Errorf("RevealItem(%q) showed %q, want %q", tc.rel, *shown, want)
		}
	}

	// 循环目录联接 cycleA -> cycleB -> cycleA：不能死循环，按目标失效拒绝。
	cycleA := filepath.Join(root, "cycleA")
	cycleB := filepath.Join(root, "cycleB")
	mkdirIn(t, root, "cycleB")
	if err := exec.Command("cmd", "/c", "mklink", "/J", cycleA, cycleB).Run(); err != nil {
		t.Skipf("cannot create junction: %v", err)
	}
	if err := os.Remove(cycleB); err != nil {
		t.Fatal(err)
	}
	if err := exec.Command("cmd", "/c", "mklink", "/J", cycleB, cycleA).Run(); err != nil {
		_ = os.Remove(cycleA)
		t.Skipf("cannot create cyclic junction: %v", err)
	}
	t.Cleanup(func() {
		_ = os.Remove(cycleA)
		_ = os.Remove(cycleB)
	})
	*shown = ""
	if res := s.RevealItem(RevealItemInput{Path: "cycleA", Gen: genOf(s)}); res.OK || res.Code != 1001 || *shown != "" {
		t.Errorf("RevealItem(cycle) = %+v, shown %q; want 1001 and no call", res, *shown)
	}
	if res := s.CreateIn(CreateInInput{Dir: "cycleA", Title: &title, Gen: genOf(s)}); res.OK || res.Code != 1001 {
		t.Errorf("CreateIn(cycle) = %+v, want 1001", res)
	}
	if res := s.CreateFolder(createFolderOf(s, "cycleA", "新目录")); res.OK || res.Code != 1001 {
		t.Errorf("CreateFolder(cycle) = %+v, want 1001", res)
	}
}
