package service

import (
	"golang.org/x/text/cases"
	"golang.org/x/text/language"
	"path/filepath"
	"strings"
	"sync"
	"tangzhi/internal/note"
)

type libraryView int

const (
	fullNotes libraryView = iota
	directoryOnly
)

type scanResult struct {
	note note.Note
	err  error
}

// Keep the publication order stable and bound temporary file buffers.
func readLibraryBatch(root string, paths []string, mode libraryView) []scanResult {
	results := make([]scanResult, len(paths))
	workers := 1
	if mode == directoryOnly {
		workers = min(4, len(paths))
	}
	var wg sync.WaitGroup
	for start := range workers {
		wg.Go(func() {
			for i := start; i < len(paths); i += workers {
				rel := paths[i]
				snap, err := snapshotFile(filepath.Join(root, filepath.FromSlash(rel)))
				if err != nil {
					results[i].err = err
					continue
				}
				n := note.Parse(rel, snap.data, snap.info.ModTime())
				if mode == directoryOnly {
					n = n.IndexEntry()
				}
				results[i].note = n
			}
		})
	}
	wg.Wait()
	return results
}

type catalogRow struct {
	note.Meta
	Title   string `json:"title"`
	Path    string `json:"path"`
	MTime   int64  `json:"mtime"`
	Preview string `json:"preview"`
}
type catalogData struct {
	Gen   uint64       `json:"gen"`
	Notes []catalogRow `json:"notes"`
}

func catalogOf(gen uint64, notes []note.Note) catalogData {
	rows := make([]catalogRow, 0, len(notes))
	for _, n := range notes {
		rows = append(rows, catalogRow{n.Meta, n.Title, n.Path, n.MTime, n.Preview()})
	}
	return catalogData{gen, rows}
}
func (s *Service) Catalog() Result {
	return wrap("Catalog", func() (any, error) { return s.scanLibrary(directoryOnly) })
}

type ReadNoteInput struct {
	Gen       uint64 `json:"gen"`
	ID        string `json:"id"`
	Path      string `json:"path"`
	BaseMTime int64  `json:"baseMtime"`
}

func (s *Service) ReadNote(in ReadNoteInput) Result {
	return wrap("ReadNote", func() (any, error) { return s.readCatalogNote(in) })
}
func (s *Service) readCatalogNote(in ReadNoteInput) (note.Note, error) {
	tok := s.captureRoot()
	s.saveMu.Lock()
	defer s.saveMu.Unlock()
	root, rel, err := s.resolveNoteTarget(tok, in.Gen, in.ID, in.Path)
	if err != nil {
		return note.Note{}, err
	}
	loaded, err := loadNote(root, rel, in.ID)
	if err != nil {
		return note.Note{}, err
	}
	s.mu.Lock()
	base, ok := s.seen[rel]
	s.mu.Unlock()
	if !ok || loaded.note.MTime != in.BaseMTime || !sameNoteContent(base, loaded.note) {
		return note.Note{}, errExternallyChanged
	}
	return loaded.note, nil
}

type SearchBatchInput struct {
	Query   string          `json:"query"`
	Targets []ReadNoteInput `json:"targets"`
}
type searchBatchData struct {
	Hits   map[string]int `json:"hits"`
	Failed int            `json:"failed"`
}

func (s *Service) SearchBodies(in SearchBatchInput) Result {
	return wrap("SearchBodies", func() (any, error) {
		if len(in.Targets) > 64 || in.Query == "" {
			return nil, errNoteNotFound
		}
		out := searchBatchData{Hits: map[string]int{}}
		lower := cases.Lower(language.Und)
		for _, target := range in.Targets {
			n, err := s.readCatalogNote(target)
			if err != nil {
				if err == errStaleRoot || err == errNoRoot {
					return nil, err
				}
				out.Failed++
				continue
			}
			text := lower.String(n.Body)
			switch strings.Index(text, in.Query) {
			case -1:
				continue
			case 0:
				out.Hits[n.Path] = 1
				if text == in.Query {
					out.Hits[n.Path] = 2
				}
			default:
				out.Hits[n.Path] = 0
			}
		}
		return out, nil
	})
}
