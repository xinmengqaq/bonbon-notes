package logx

import (
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
	"time"

	"go.uber.org/zap"
)

func lines(texts ...string) [][]byte {
	out := make([][]byte, len(texts))
	for i, s := range texts {
		out[i] = []byte(s + "\n")
	}
	return out
}

func slices(t *testing.T, dir string) []string {
	t.Helper()
	ents, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	var days []string
	for _, e := range ents {
		if sliceName.MatchString(e.Name()) {
			days = append(days, strings.TrimSuffix(e.Name(), suffix))
		}
	}
	sort.Strings(days)
	return days
}

func read(t *testing.T, path string) string {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func writeLine(path, text string) error {
	return os.WriteFile(path, []byte(text+"\n"), 0o644)
}

func newTestFiles(t *testing.T, clock *time.Time) *files {
	t.Helper()
	f, err := openFiles(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	f.now = func() time.Time { return *clock }
	t.Cleanup(func() { f.Close() })
	return f
}

func prune(f *files) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.prune()
}

func TestFilesSliceByDay(t *testing.T) {
	clock := time.Date(2026, 12, 31, 23, 59, 0, 0, time.Local)
	f := newTestFiles(t, &clock)

	if err := f.write(lines("a", "b")); err != nil {
		t.Fatal(err)
	}
	clock = clock.Add(2 * time.Minute) // 第二天 00:01
	if err := f.write(lines("c")); err != nil {
		t.Fatal(err)
	}

	if got := read(t, filepath.Join(f.dir, "2026-12-31.jsonl")); got != "a\nb\n" {
		t.Errorf("2026-12-31.jsonl = %q, want the two lines of that day", got)
	}
	if got := read(t, filepath.Join(f.dir, "2027-01-01.jsonl")); got != "c\n" {
		t.Errorf("2027-01-01.jsonl = %q, want the line of the new day", got)
	}
	if got := slices(t, f.dir); len(got) != 2 {
		t.Errorf("slices = %v, want exactly the two days", got)
	}
}

func TestFilesPruneByAge(t *testing.T) {
	clock := time.Date(2026, 12, 12, 9, 0, 0, 0, time.Local)
	f := newTestFiles(t, &clock)
	for _, age := range []int{40, 31, 30, 29, 1} {
		day := clock.AddDate(0, 0, -age).Format(dayLayout)
		if err := writeLine(filepath.Join(f.dir, day+suffix), "x"); err != nil {
			t.Fatal(err)
		}
	}

	prune(f)

	want := []string{"2026-11-12", "2026-11-13", "2026-12-11"} // 30 天前、29 天前、昨天
	if got := slices(t, f.dir); strings.Join(got, ",") != strings.Join(want, ",") {
		t.Errorf("slices = %v, want %v", got, want)
	}
}

func TestFilesPruneBySize(t *testing.T) {
	maxBytes = 10
	t.Cleanup(func() { maxBytes = 20 << 20 })
	clock := time.Date(2026, 12, 12, 9, 0, 0, 0, time.Local)
	f := newTestFiles(t, &clock)
	for _, age := range []int{3, 2, 1, 0} {
		day := clock.AddDate(0, 0, -age).Format(dayLayout)
		if err := writeLine(filepath.Join(f.dir, day+suffix), "12345"); err != nil { // 6 字节
			t.Fatal(err)
		}
	}

	prune(f)

	if got := slices(t, f.dir); len(got) != 1 || got[0] != "2026-12-12" {
		t.Errorf("slices = %v, want only today's: four 6-byte files are 24 bytes, the cap is 10", got)
	}
}

func TestFilesLeaveOtherFilesAlone(t *testing.T) {
	clock := time.Date(2026, 12, 12, 9, 0, 0, 0, time.Local)
	f := newTestFiles(t, &clock)
	others := []string{"crash.log", "window-state.json", "notes.txt", "2020-01-01.log"}
	for _, name := range others {
		if err := os.WriteFile(filepath.Join(f.dir, name), []byte("x"), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	prune(f)

	for _, name := range others {
		if _, err := os.Stat(filepath.Join(f.dir, name)); err != nil {
			t.Errorf("%s was touched: %v", name, err)
		}
	}
}

func TestOpenCarriesBufferedStartupLogs(t *testing.T) {
	dir := t.TempDir()
	l := newLogger(false)
	l.For(Boot).Info("ConfigLoaded")
	if !l.open(filepath.Join(dir, "logs")) {
		t.Fatal("open() failed")
	}
	l.For(Boot).Info("Ready", zap.Bool("root", false))
	l.state.stop(time.Second)

	got := read(t, filepath.Join(dir, "logs", time.Now().Format(dayLayout)+suffix))
	one := strings.Count(got, `"op":"ConfigLoaded"`)
	two := strings.Count(got, `"op":"Ready"`)
	if one != 1 || two != 1 || strings.Count(got, "\n") != 2 {
		t.Errorf("today's slice = %q, want the two startup lines, one each", got)
	}
}
