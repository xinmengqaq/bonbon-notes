package logx

import (
	"bytes"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
)

const (
	dayLayout = "2006-01-02"
	suffix    = ".jsonl"
	keepDays  = 30
)

var maxBytes int64 = 20 << 20

// sliceName 只认日志切片的名字；目录里别的文件一概不碰。
var sliceName = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}\.jsonl$`)

type files struct {
	dir string
	now func() time.Time // 测试里可以拨快

	mu  sync.Mutex
	day string
	f   *os.File
}

func openFiles(dir string) (*files, error) {
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, err
	}
	f := &files{dir: dir, now: time.Now}
	f.prune()
	return f, nil
}

func (f *files) write(lines [][]byte) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if day := f.now().Format(dayLayout); day != f.day {
		if err := f.rotate(day); err != nil {
			return err
		}
	}
	_, err := f.f.Write(bytes.Join(lines, nil))
	return err
}

// rotate 要求调用方已持有 f.mu。
func (f *files) rotate(day string) error {
	file, err := os.OpenFile(filepath.Join(f.dir, day+suffix), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
	if err != nil {
		return err
	}
	if f.f != nil {
		f.f.Close()
	}
	f.f, f.day = file, day
	f.prune()
	return nil
}

// prune 不删当天的切片；调用方要持有 f.mu。
func (f *files) prune() {
	ents, err := os.ReadDir(f.dir)
	if err != nil {
		return
	}
	type slice struct {
		day  string
		size int64
	}
	var slices []slice
	var total int64
	for _, ent := range ents {
		name := ent.Name()
		info, err := ent.Info()
		if err != nil || !ent.Type().IsRegular() || !sliceName.MatchString(name) {
			continue
		}
		slices = append(slices, slice{strings.TrimSuffix(name, suffix), info.Size()})
		total += info.Size()
	}
	sort.Slice(slices, func(i, j int) bool { return slices[i].day < slices[j].day })

	oldest := f.now().AddDate(0, 0, -keepDays).Format(dayLayout)
	today := f.now().Format(dayLayout)
	for _, s := range slices {
		if s.day >= today {
			continue
		}
		if s.day < oldest || total > maxBytes {
			if os.Remove(filepath.Join(f.dir, s.day+suffix)) == nil {
				total -= s.size
			}
		}
	}
}

func (f *files) Close() error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.f == nil {
		return nil
	}
	err := f.f.Close()
	f.f, f.day = nil, ""
	return err
}
