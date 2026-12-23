package service

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestCatalogLazyReadAndSearch(t *testing.T) {
	root := t.TempDir()
	body := strings.Repeat("abc", 1000) + "Needle"
	writeNote(t, root, "a.md", "---\nid: a\n---\n"+body)
	s := startWith(t, root)
	res := s.Catalog()
	if !res.OK {
		t.Fatal(res)
	}
	data := res.Data.(catalogData)
	r := data.Notes[0]
	wire, _ := json.Marshal(data)
	if strings.Contains(string(wire), "Needle") || strings.Contains(string(wire), `"body"`) || s.seen[r.Path].Body != "" {
		t.Fatal("body retained")
	}
	in := ReadNoteInput{Gen: data.Gen, Path: r.Path, ID: r.ID, BaseMTime: r.MTime}
	n, err := s.readCatalogNote(in)
	if err != nil || !strings.Contains(n.Body, "Needle") {
		t.Fatal(err)
	}
	search := s.SearchBodies(SearchBatchInput{Query: "needle", Targets: []ReadNoteInput{in}})
	if !search.OK {
		t.Fatal(search)
	}
	if _, ok := search.Data.(searchBatchData).Hits[r.Path]; !ok {
		t.Fatal("missing hit")
	}
	stale := in
	stale.Gen++
	if s.ReadNote(stale).OK {
		t.Fatal("stale project")
	}
	ev := captureWatch(s)
	writeNote(t, root, "a.md", "---\nid: a\n---\nchanged externally")
	if s.ReadNote(in).OK {
		t.Fatal("stale read")
	}
	s.pollWatch()
	if len(*ev) != 1 || (*ev)[0].Note == nil || !strings.Contains((*ev)[0].Note.Body, "externally") || s.seen[r.Path].Body != "" {
		t.Fatalf("events: %+v", *ev)
	}
}
func TestCatalogSaveAndRetry(t *testing.T) {
	root := t.TempDir()
	writeNote(t, root, "plain.md", "original")
	s := startWith(t, root)
	data := s.Catalog().Data.(catalogData)
	r := data.Notes[0]
	in := ReadNoteInput{Gen: data.Gen, Path: r.Path, ID: r.ID, BaseMTime: r.MTime}
	fail := true
	withReadHook(t, func(path string, next func(string) ([]byte, error)) ([]byte, error) {
		if fail {
			return nil, os.ErrPermission
		}
		return next(path)
	})
	if s.ReadNote(in).OK {
		t.Fatal("read failure ignored")
	}
	fail = false
	n, err := s.readCatalogNote(in)
	if err != nil || n.Body != "original" {
		t.Fatal(err)
	}
	result := s.SaveBody(SaveInput{Gen: data.Gen, ID: r.ID, Path: r.Path, BaseMTime: r.MTime, Body: "updated"})
	if !result.OK {
		t.Fatal(result)
	}
	raw, err := os.ReadFile(filepath.Join(root, r.Path))
	if err != nil || !strings.Contains(string(raw), "updated") || s.seen[r.Path].Body != "" {
		t.Fatal("save/index mismatch")
	}
}
