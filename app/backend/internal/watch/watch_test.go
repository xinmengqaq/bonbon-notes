package watch

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func write(t *testing.T, root, rel, content string) {
	t.Helper()
	p := filepath.Join(root, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte(content), 0o666); err != nil {
		t.Fatal(err)
	}
}

func poll(t *testing.T, w *Watcher, root string) []Change {
	t.Helper()
	changes, err := w.Poll(root)
	if err != nil {
		t.Fatal(err)
	}
	return changes
}

func confirmAll(w *Watcher, root string, changes []Change) {
	for _, c := range changes {
		w.Confirm(root, c.Path)
	}
}

func TestResetMakesWhatIsOnDiskTheBaseline(t *testing.T) {
	root := t.TempDir()
	write(t, root, "notes/一月.md", "旧")
	w := New()
	if err := w.Reset(root); err != nil {
		t.Fatal(err)
	}
	if changes := poll(t, w, root); len(changes) != 0 {
		t.Fatalf("changes after Reset = %v, want none", changes)
	}
}

func TestPollReportsModifiedAddedAndRemovedAfterConfirm(t *testing.T) {
	root := t.TempDir()
	write(t, root, "notes/一月.md", "旧")
	w := New()
	if err := w.Reset(root); err != nil {
		t.Fatal(err)
	}

	write(t, root, "notes/一月.md", "新正文长一点")
	write(t, root, "notes/二月.md", "新篇")
	changes := poll(t, w, root)
	byPath := map[string]Change{}
	for _, c := range changes {
		byPath[c.Path] = c
	}
	if len(byPath) != 2 {
		t.Fatalf("changes = %v, want 一月 modified and 二月 added", changes)
	}
	if c := byPath["notes/一月.md"]; c.Kind != Modified {
		t.Errorf("一月 = %v, want Modified", c.Kind)
	}
	if c := byPath["notes/二月.md"]; c.Kind != Added {
		t.Errorf("二月 = %v, want Added", c.Kind)
	}
	confirmAll(w, root, changes)
	if again := poll(t, w, root); len(again) != 0 {
		t.Fatalf("confirmed changes reported again: %v", again)
	}

	write(t, root, "notes/一月.md", "又改了")
	if err := os.Remove(filepath.Join(root, "notes", "二月.md")); err != nil {
		t.Fatal(err)
	}
	changes = poll(t, w, root)
	byPath = map[string]Change{}
	for _, c := range changes {
		byPath[c.Path] = c
	}
	if byPath["notes/一月.md"].Kind != Modified {
		t.Errorf("一月 = %+v, want Modified", byPath["notes/一月.md"])
	}
	if byPath["notes/二月.md"].Kind != Removed {
		t.Errorf("二月 = %+v, want Removed", byPath["notes/二月.md"])
	}
}

func TestOwnWriteWithMatchingStampIsIgnored(t *testing.T) {
	root := t.TempDir()
	write(t, root, "notes/一月.md", "旧")
	w := New()
	if err := w.Reset(root); err != nil {
		t.Fatal(err)
	}

	write(t, root, "notes/一月.md", "自己写的新正文")
	info, err := os.Stat(filepath.Join(root, "notes", "一月.md"))
	if err != nil {
		t.Fatal(err)
	}
	w.RecordWrite("notes/一月.md", info.ModTime().UnixMilli(), info.Size())
	if changes := poll(t, w, root); len(changes) != 0 {
		t.Fatalf("own write reported as external: %v", changes)
	}
	if changes := poll(t, w, root); len(changes) != 0 {
		t.Fatalf("own write reported again: %v", changes)
	}
}

func TestOwnWriteThatWasOverwrittenExternallyIsReported(t *testing.T) {
	root := t.TempDir()
	write(t, root, "notes/一月.md", "旧")
	w := New()
	if err := w.Reset(root); err != nil {
		t.Fatal(err)
	}

	write(t, root, "notes/一月.md", "自己写的")
	own, err := os.Stat(filepath.Join(root, "notes", "一月.md"))
	if err != nil {
		t.Fatal(err)
	}
	w.RecordWrite("notes/一月.md", own.ModTime().UnixMilli(), own.Size())

	write(t, root, "notes/一月.md", "别人又改成了更长的正文")
	changes := poll(t, w, root)
	if len(changes) != 1 || changes[0].Path != "notes/一月.md" || changes[0].Kind != Modified {
		t.Fatalf("changes = %v, want the external overwrite reported", changes)
	}
}

func TestOwnRemoveIsIgnored(t *testing.T) {
	root := t.TempDir()
	write(t, root, "notes/一月.md", "旧")
	w := New()
	if err := w.Reset(root); err != nil {
		t.Fatal(err)
	}

	if err := os.Remove(filepath.Join(root, "notes", "一月.md")); err != nil {
		t.Fatal(err)
	}
	w.RecordRemove("notes/一月.md")
	if changes := poll(t, w, root); len(changes) != 0 {
		t.Fatalf("own remove reported as external: %v", changes)
	}
}

func TestPollFollowsTheCurrentRootAndClearsOldEvents(t *testing.T) {
	first, second := t.TempDir(), t.TempDir()
	write(t, first, "notes/旧库.md", "旧")
	write(t, second, "notes/新库.md", "新")
	w := New()
	if err := w.Reset(first); err != nil {
		t.Fatal(err)
	}
	write(t, first, "notes/旧库.md", "旧库被别人改了")

	changes, err := w.Poll(second)
	if err != nil {
		t.Fatal(err)
	}
	if len(changes) != 0 {
		t.Fatalf("changes after a root switch = %v, want none", changes)
	}
	write(t, second, "notes/新增.md", "新库新增")
	changes = poll(t, w, second)
	if len(changes) != 1 || changes[0].Path != "notes/新增.md" || changes[0].Kind != Added {
		t.Fatalf("changes = %v, want only the new root's add", changes)
	}
}

func TestScanOnlyLooksAtMarkdownOutsideAppDirectories(t *testing.T) {
	root := t.TempDir()
	write(t, root, "notes/一月.md", "一")
	write(t, root, "notes/附图.txt", "不是笔记")
	write(t, root, "covers/封面.md", "不扫")
	write(t, root, "media/2026/图.md", "不扫")
	write(t, root, ".日记/今天.md", "点目录也要扫")
	res, err := Scan(root)
	if err != nil {
		t.Fatal(err)
	}
	if len(res.Entries) != 2 {
		t.Fatalf("entries = %v, want notes/一月.md and .日记/今天.md", res.Entries)
	}
	for _, rel := range []string{"notes/一月.md", ".日记/今天.md"} {
		if _, ok := res.Entries[rel]; !ok {
			t.Errorf("%s missing: %v", rel, res.Entries)
		}
	}
	if len(res.Unreadable) != 0 {
		t.Errorf("unreadable = %v, want none", res.Unreadable)
	}
}

// 单文件 Stat 失败让本轮扫描不完整：既不报删除，也不推进失败路径的基线。
func TestStatFailureSuppressesRemovalsUntilNextCompleteScan(t *testing.T) {
	root := t.TempDir()
	write(t, root, "notes/保留.md", "A")
	write(t, root, "notes/失败.md", "B")
	w := New()
	if err := w.Reset(root); err != nil {
		t.Fatal(err)
	}

	// 失败.md 这一轮 Stat 报权限错；保留下来的另一篇被删了。
	if err := os.Remove(filepath.Join(root, "notes", "保留.md")); err != nil {
		t.Fatal(err)
	}
	oldStat := statFile
	t.Cleanup(func() { statFile = oldStat })
	statFile = func(path string) (os.FileInfo, error) {
		if filepath.Base(path) == "失败.md" {
			return nil, errors.New("permission denied")
		}
		return oldStat(path)
	}
	changes := poll(t, w, root)
	if len(changes) != 0 {
		t.Fatalf("incomplete scan reported changes: %v", changes)
	}

	statFile = oldStat
	write(t, root, "notes/失败.md", "B 改了更长")
	changes = poll(t, w, root)
	kinds := map[string]Kind{}
	for _, c := range changes {
		kinds[c.Path] = c.Kind
	}
	if kinds["notes/失败.md"] != Modified {
		t.Errorf("失败.md = %v, want Modified", kinds["notes/失败.md"])
	}
	if kinds["notes/保留.md"] != Removed {
		t.Errorf("保留.md = %v, want Removed after a complete scan", kinds["notes/保留.md"])
	}
}

// List 暂时读不了的路径登记后，即使 mtime+size 没再变也要重试；确认成功后不再重报。
func TestMarkRetryReportsSameStampUntilConfirmed(t *testing.T) {
	root := t.TempDir()
	write(t, root, "notes/重试.md", "原文")
	w := New()
	if err := w.Reset(root); err != nil {
		t.Fatal(err)
	}
	w.MarkRetry(root, []string{"notes/重试.md"})

	changes := poll(t, w, root)
	if len(changes) != 1 || changes[0].Path != "notes/重试.md" {
		t.Fatalf("retry changes = %v, want notes/重试.md", changes)
	}
	// 未确认：下一轮仍然报告，并取当前磁盘的状态而不是回放旧内容。
	write(t, root, "notes/重试.md", "原文改长了")
	changes = poll(t, w, root)
	if len(changes) != 1 || changes[0].Size != int64(len("原文改长了")) {
		t.Fatalf("retry changes = %v, want the current size", changes)
	}
	confirmAll(w, root, changes)
	if again := poll(t, w, root); len(again) != 0 {
		t.Fatalf("confirmed retry reported again: %v", again)
	}
}

// List 登记的重试项在下一轮 Stat 失败时不能被清掉；同戳恢复后仍要报一次，确认后不再重报。
func TestMarkRetrySurvivesStatFailureUntilConfirmed(t *testing.T) {
	root := t.TempDir()
	write(t, root, "notes/重试.md", "原文")
	w := New()
	if err := w.Reset(root); err != nil {
		t.Fatal(err)
	}
	w.MarkRetry(root, []string{"notes/重试.md"})
	oldStat := statFile
	t.Cleanup(func() { statFile = oldStat })
	statFile = func(path string) (os.FileInfo, error) {
		if filepath.Base(path) == "重试.md" {
			return nil, errors.New("permission denied")
		}
		return oldStat(path)
	}
	if changes := poll(t, w, root); len(changes) != 0 {
		t.Fatalf("changes while Stat fails = %v, want none", changes)
	}
	statFile = oldStat
	changes := poll(t, w, root)
	if len(changes) != 1 || changes[0].Path != "notes/重试.md" || changes[0].Kind != Modified {
		t.Fatalf("recovered retry changes = %v, want the same-stamp Modified", changes)
	}
	confirmAll(w, root, changes)
	if again := poll(t, w, root); len(again) != 0 {
		t.Fatalf("confirmed retry reported again: %v", again)
	}
}

// 新建路径 RecordWrite 后基线也覆盖它：第一次 Poll 前被外部删除要报 Removed，不能无声残留。
func TestRecordWriteCoversNewPathForImmediateDelete(t *testing.T) {
	root := t.TempDir()
	w := New()
	if err := w.Reset(root); err != nil {
		t.Fatal(err)
	}
	write(t, root, "notes/新.md", "新内容")
	info, err := os.Stat(filepath.Join(root, "notes", "新.md"))
	if err != nil {
		t.Fatal(err)
	}
	w.RecordWrite("notes/新.md", info.ModTime().UnixMilli(), info.Size())
	if err := os.Remove(filepath.Join(root, "notes", "新.md")); err != nil {
		t.Fatal(err)
	}
	changes := poll(t, w, root)
	if len(changes) != 1 || changes[0].Path != "notes/新.md" || changes[0].Kind != Removed {
		t.Fatalf("immediate external delete = %v, want Removed for the new path", changes)
	}
	confirmAll(w, root, changes)
	if again := poll(t, w, root); len(again) != 0 {
		t.Fatalf("confirmed delete reported again: %v", again)
	}
}

// 新建路径 RecordWrite 后立即被外部改名：第一轮就要同时看到旧路径 Removed 与新路径 Added。
func TestRecordWriteCoversNewPathForImmediateRename(t *testing.T) {
	root := t.TempDir()
	w := New()
	if err := w.Reset(root); err != nil {
		t.Fatal(err)
	}
	write(t, root, "notes/新.md", "新内容")
	info, err := os.Stat(filepath.Join(root, "notes", "新.md"))
	if err != nil {
		t.Fatal(err)
	}
	w.RecordWrite("notes/新.md", info.ModTime().UnixMilli(), info.Size())
	if err := os.Rename(filepath.Join(root, "notes", "新.md"), filepath.Join(root, "notes", "改.md")); err != nil {
		t.Fatal(err)
	}
	changes := poll(t, w, root)
	kinds := map[string]Kind{}
	for _, c := range changes {
		kinds[c.Path] = c.Kind
	}
	if len(changes) != 2 || kinds["notes/新.md"] != Removed || kinds["notes/改.md"] != Added {
		t.Fatalf("immediate external rename = %v, want Removed+Added", changes)
	}
	confirmAll(w, root, changes)
	if again := poll(t, w, root); len(again) != 0 {
		t.Fatalf("confirmed rename reported again: %v", again)
	}
}

// 新建后紧接外部覆盖：自己的戳不匹配，不能吃掉外部改动，按 Modified 报。
func TestRecordWriteNewPathReportsImmediateExternalOverwrite(t *testing.T) {
	root := t.TempDir()
	w := New()
	if err := w.Reset(root); err != nil {
		t.Fatal(err)
	}
	write(t, root, "notes/新.md", "自己的内容")
	path := filepath.Join(root, "notes", "新.md")
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	w.RecordWrite("notes/新.md", info.ModTime().UnixMilli(), info.Size())

	write(t, root, "notes/新.md", "外部紧接着覆盖的新内容")
	at := info.ModTime().Add(2 * time.Minute)
	if err := os.Chtimes(path, at, at); err != nil {
		t.Fatal(err)
	}
	changes := poll(t, w, root)
	if len(changes) != 1 || changes[0].Path != "notes/新.md" || changes[0].Kind != Modified || changes[0].Size != int64(len("外部紧接着覆盖的新内容")) {
		t.Fatalf("immediate external overwrite = %v, want Modified with the external size", changes)
	}
}

func TestRetryThatDisappearedBecomesRemoval(t *testing.T) {
	root := t.TempDir()
	write(t, root, "notes/曾不可读.md", "原文")
	w := New()
	if err := w.Reset(root); err != nil {
		t.Fatal(err)
	}
	w.MarkRetry(root, []string{"notes/曾不可读.md"})
	if err := os.Remove(filepath.Join(root, "notes", "曾不可读.md")); err != nil {
		t.Fatal(err)
	}
	changes := poll(t, w, root)
	if len(changes) != 1 || changes[0].Kind != Removed || changes[0].Path != "notes/曾不可读.md" {
		t.Fatalf("changes = %v, want Removed", changes)
	}
}
