package service

import (
	"errors"
	"fmt"
	"path"
	"slices"
	"strings"
	"time"

	"tangzhi/internal/library"
	"tangzhi/internal/media"
	"tangzhi/internal/note"
)

type copyInnerNote struct {
	oldRel     string
	newRel     string
	loaded     loadedNote
	newID      string
	cover      *media.File
	out        []byte
	content    note.Note
	unresolved bool
	mtime      int64
}

type copyFolderPlan struct {
	source *folderSource
	newRel string
	inner  []*copyInnerNote
	byOld  map[string]*copyInnerNote
}

type copyNotePlan struct {
	source     *noteSource
	newRel     string
	newID      string
	cover      *media.File
	out        []byte
	content    note.Note
	unresolved bool
}

type copyPlan struct {
	inputs     *transferInputs
	preview    bool
	folders    []*copyFolderPlan
	notes      []*copyNotePlan
	unresolved []string
	at         time.Time
}

func cloneTags(src []string) []string {
	out := slices.Clone(src)
	if out == nil {
		return []string{}
	}
	return out
}

func (s *Service) planCopy(inputs *transferInputs, preview bool) (*copyPlan, error) {
	root := inputs.root
	occupied, err := library.TakenIn(root, inputs.destRel)
	if err != nil {
		return nil, readError(err)
	}
	plan := &copyPlan{inputs: inputs, preview: preview, at: s.now()}
	planned := map[string]bool{}
	nextFolderRel := func(base string) string {
		for i := 1; ; i++ {
			name := base
			if i > 1 {
				name = fmt.Sprintf("%s (%d)", base, i)
			}
			rel := path.Join(inputs.destRel, name)
			key := strings.ToLower(name)
			if planned[key] || occupied(rel) || library.IsAppPath(rel) {
				continue
			}
			planned[key] = true
			return rel
		}
	}
	nextNoteRel := func(stem string) string {
		taken := func(candidate string) bool {
			key := strings.ToLower(path.Base(candidate))
			return occupied(candidate) || planned[key] || library.IsAppPath(candidate)
		}
		rel := note.FileRel(path.Join(inputs.destRel, stem+".md"), stem, taken)
		planned[strings.ToLower(path.Base(rel))] = true
		return rel
	}
	for _, f := range inputs.folders {
		newRel := nextFolderRel(path.Base(f.rel))
		plan.folders = append(plan.folders, &copyFolderPlan{source: f, newRel: newRel, byOld: map[string]*copyInnerNote{}})
	}
	for _, n := range inputs.notes {
		newRel := nextNoteRel(n.loaded.note.Title)
		plan.notes = append(plan.notes, &copyNotePlan{source: n, newRel: newRel})
	}

	var folderMoves, noteMoves []pathPair
	for _, f := range plan.folders {
		folderMoves = append(folderMoves, pathPair{from: f.source.rel, to: f.newRel})
	}
	for _, n := range plan.notes {
		noteMoves = append(noteMoves, pathPair{from: n.source.rel, to: n.newRel})
	}
	mapPath := func(old string) (string, bool) {
		clean := cleanRelSlash(old)
		for _, fm := range folderMoves {
			if rest, ok := pathPrefixRest(clean, fm.from); ok {
				return path.Join(fm.to, rest), true
			}
		}
		for _, nm := range noteMoves {
			if sameRelPath(clean, nm.from) {
				return nm.to, true
			}
		}
		return "", false
	}

	indexed := s.indexedIDs(root)
	usedIDs := map[string]bool{}
	for _, f := range plan.folders {
		for _, oldInner := range f.source.scan.noteRels {
			loaded, err := loadNoteAt(root, oldInner)
			if err != nil {
				return nil, err
			}
			if id, ok := indexed[oldInner]; ok && id != loaded.note.ID {
				return nil, errExternallyChanged
			}
			newInner := path.Join(f.newRel, relRest(oldInner, f.source.rel))
			inner := &copyInnerNote{oldRel: oldInner, newRel: newInner, loaded: loaded}
			body := loaded.note.Body
			rewritten, rerr := media.RewriteRefs(loaded.note.Body, oldInner, newInner, mapPath)
			if rerr != nil {
				if !errors.Is(rerr, media.ErrReferenceUnsafe) {
					return nil, rerr
				}
				inner.unresolved = true
				plan.unresolved = append(plan.unresolved, oldInner)
			} else {
				body = rewritten
			}
			if !preview {
				newID, err := s.freshUntakenID(usedIDs)
				if err != nil {
					return nil, err
				}
				usedIDs[newID] = true
				inner.newID = newID
				if loaded.note.Cover != "" && media.OwnsCover(loaded.note.ID, loaded.note.Cover) {
					if f, ok := copyCover(root, newID, loaded.note.Cover); ok {
						inner.cover = &f
					}
				}
				content := note.Note{Meta: note.Meta{ID: newID, Tags: cloneTags(loaded.note.Tags), Created: plan.at, Updated: plan.at}, Body: body}
				if inner.cover != nil {
					content.Cover = inner.cover.Rel
				}
				out, err := note.Render(content)
				if err != nil {
					return nil, err
				}
				inner.content, inner.out = content, out
			}
			f.inner = append(f.inner, inner)
			f.byOld[cleanRelSlash(oldInner)] = inner
		}
	}
	for _, n := range plan.notes {
		src := n.source
		body := src.loaded.note.Body
		rewritten, rerr := media.RewriteRefs(src.loaded.note.Body, src.rel, n.newRel, mapPath)
		if rerr != nil {
			if !errors.Is(rerr, media.ErrReferenceUnsafe) {
				return nil, rerr
			}
			n.unresolved = true
			plan.unresolved = append(plan.unresolved, src.rel)
		} else {
			body = rewritten
		}
		if !preview {
			newID, err := s.freshUntakenID(usedIDs)
			if err != nil {
				return nil, err
			}
			usedIDs[newID] = true
			n.newID = newID
			if src.loaded.note.Cover != "" && media.OwnsCover(src.loaded.note.ID, src.loaded.note.Cover) {
				if f, ok := copyCover(root, newID, src.loaded.note.Cover); ok {
					n.cover = &f
				}
			}
			content := note.Note{Meta: note.Meta{ID: newID, Tags: cloneTags(src.loaded.note.Tags), Created: plan.at, Updated: plan.at}, Body: body}
			if n.cover != nil {
				content.Cover = n.cover.Rel
			}
			out, err := note.Render(content)
			if err != nil {
				return nil, err
			}
			n.content, n.out = content, out
		}
	}
	return plan, nil
}

func (p *copyPlan) precheck() PrecheckItemsData {
	data := PrecheckItemsData{Items: make([]PrecheckItem, 0, len(p.folders)+len(p.notes))}
	for _, f := range p.folders {
		item := PrecheckItem{Kind: "folder", Path: f.source.rel, Target: f.newRel,
			Notes: f.source.scan.notes, OtherFiles: f.source.scan.otherFiles, Subfolders: f.source.scan.subfolders,
			Fingerprint: f.source.scan.fingerprint}
		for _, inner := range f.inner {
			if inner.unresolved {
				item.Unresolved = append(item.Unresolved, inner.oldRel)
			}
		}
		data.Items = append(data.Items, item)
	}
	for _, n := range p.notes {
		item := PrecheckItem{Kind: "note", ID: n.source.id, Path: n.source.rel, Target: n.newRel, Notes: 1}
		if n.unresolved {
			item.Unresolved = []string{n.source.rel}
		}
		data.Items = append(data.Items, item)
	}
	return data
}
