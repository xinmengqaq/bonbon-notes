package projects

import (
	"bytes"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"tangzhi/internal/atomic"
)

var (
	ErrRead      = errors.New("projects: cannot read list")
	ErrChanged   = errors.New("projects: selection no longer valid")
	ErrDuplicate = errors.New("projects: directory already registered")
	ErrWrite     = errors.New("projects: cannot save list")
)

type Entry struct {
	ID           string `json:"id"`
	Name         string `json:"name"`
	Path         string `json:"path"`
	Pinned       bool   `json:"pinned"`
	LastOpenedAt int64  `json:"lastOpenedAt"`
}

type List struct {
	Version  int     `json:"version"`
	Projects []Entry `json:"projects"`
	path     string
	original []byte
}

func SamePath(a, b string) bool {
	return strings.EqualFold(filepath.Clean(a), filepath.Clean(b))
}

func (l *List) index(path string) int {
	return slices.IndexFunc(l.Projects, func(e Entry) bool { return SamePath(e.Path, path) })
}

func Load(appData string) (*List, error) {
	path := filepath.Join(appData, "projects.json")
	data, err := os.ReadFile(path)
	if errors.Is(err, fs.ErrNotExist) {
		return &List{Version: 1, Projects: []Entry{}, path: path}, nil
	}
	if err != nil {
		return nil, fmt.Errorf("%w: %w", ErrRead, err)
	}
	var l List
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&l); err != nil {
		return nil, fmt.Errorf("%w: %w", ErrRead, err)
	}
	if !json.Valid(data) || l.Version != 1 || l.Projects == nil {
		return nil, ErrRead
	}
	ids := make(map[string]bool)
	for i, e := range l.Projects {
		if e.ID == "" || ids[e.ID] || strings.TrimSpace(e.Name) == "" || !filepath.IsAbs(e.Path) || l.index(e.Path) != i {
			return nil, ErrRead
		}
		ids[e.ID] = true
	}
	l.path, l.original = path, data
	return &l, nil
}

// Match 用整条快照核验用户看到的目标，不能仅按旧 ID 打开已被重定位的目录。
func (l *List) Match(previous Entry) (*Entry, error) {
	i := slices.Index(l.Projects, previous)
	if i < 0 {
		return nil, ErrChanged
	}
	return &l.Projects[i], nil
}

func (l *List) Remember(root string) error {
	if !filepath.IsAbs(root) {
		return ErrChanged
	}
	root = filepath.Clean(root)
	i := l.index(root)
	if i < 0 {
		i = len(l.Projects)
		name := filepath.Base(root)
		if name == string(filepath.Separator) || strings.TrimSpace(name) == "" {
			name = root
		}
		l.Projects = append(l.Projects, Entry{ID: rand.Text(), Name: name, Path: root})
	}
	l.Projects[i].LastOpenedAt = time.Now().UnixMilli()
	return nil
}

func (l *List) Relocate(e *Entry, path string) error {
	if !filepath.IsAbs(path) {
		return ErrChanged
	}
	if l.index(path) >= 0 && !SamePath(path, e.Path) {
		return ErrDuplicate
	}
	e.Path = filepath.Clean(path)
	return nil
}

func (l *List) Remove(e *Entry) {
	i := slices.Index(l.Projects, *e)
	l.Projects = slices.Delete(l.Projects, i, i+1)
}

func (l *List) Save() error {
	data, err := json.Marshal(l)
	if err != nil {
		return fmt.Errorf("%w: %w", ErrWrite, err)
	}
	if l.original == nil {
		if err = os.MkdirAll(filepath.Dir(l.path), 0o755); err == nil {
			_, err = atomic.WriteNew(l.path, data)
		}
	} else {
		_, err = atomic.WriteIf(l.path, data, func() error {
			current, err := os.ReadFile(l.path)
			if err != nil {
				return fmt.Errorf("recheck projects: %w", err)
			}
			if !bytes.Equal(current, l.original) {
				return ErrChanged
			}
			return nil
		})
	}
	if err != nil {
		return fmt.Errorf("%w: %w", ErrWrite, err)
	}
	l.original = data
	return nil
}
