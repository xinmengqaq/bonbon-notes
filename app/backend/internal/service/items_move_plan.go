package service

import (
	"errors"
	"path"
	"path/filepath"
	"strings"

	"tangzhi/internal/library"
	"tangzhi/internal/media"
	"tangzhi/internal/note"
)

// MoveItemsInput 是 MoveItems 的入参：目标目录、要移动的笔记或文件夹与发起时的库代际。
type MoveItemsInput struct {
	Gen   uint64       `json:"gen"`
	Dest  string       `json:"dest"`
	Items []ItemTarget `json:"items"`
}

// MovedItem 是移动或重命名后的一项：笔记带更新后的 Note（路径、mtime 与改写后的正文），
// 文件夹不带 Note；NoOp 表示已在目标目录、没有写盘。
type MovedItem struct {
	Kind string     `json:"kind"`
	ID   string     `json:"id,omitempty"`
	From string     `json:"from"`
	To   string     `json:"to"`
	NoOp bool       `json:"noop,omitempty"`
	Note *note.Note `json:"note,omitempty"`
}

// MoveItemsData 是 MoveItems 的返回数据：归并后的顶层对象与随文件夹移动的夹内笔记旧/新路径。
type MoveItemsData struct {
	Moved []MovedItem `json:"moved"`
}

type moveFolderPlan struct {
	source   *folderSource
	newRel   string
	newFull  string
	noop     bool
	conflict bool
	inner    []*moveInnerNote
}

type moveInnerNote struct {
	oldRel     string
	newRel     string
	loaded     loadedNote
	content    note.Note
	out        []byte
	write      bool
	unresolved bool
}

type moveNotePlan struct {
	source     *noteSource
	newRel     string
	noop       bool
	conflict   bool
	content    note.Note
	out        []byte
	unresolved bool
}

type movePlan struct {
	inputs       *transferInputs
	folders      []*moveFolderPlan
	notes        []*moveNotePlan
	conflicts    []string
	unresolved   []string
	externalRefs []string
}

type targetNameRef struct {
	newRel   string
	base     string
	conflict *bool
}

func (s *Service) planMove(inputs *transferInputs) (*movePlan, error) {
	root := inputs.root
	occupied, err := library.TakenIn(root, inputs.destRel)
	if err != nil {
		return nil, readError(err)
	}
	plan := &movePlan{inputs: inputs}
	var refs []targetNameRef
	for _, f := range inputs.folders {
		newRel := path.Join(inputs.destRel, path.Base(f.rel))
		noop := sameRelPath(path.Dir(f.rel), inputs.destRel)
		mf := &moveFolderPlan{source: f, newRel: newRel, newFull: filepath.Join(root, filepath.FromSlash(newRel)), noop: noop}
		plan.folders = append(plan.folders, mf)
		if !noop {
			refs = append(refs, targetNameRef{newRel: newRel, base: path.Base(f.rel), conflict: &mf.conflict})
		}
	}
	for _, n := range inputs.notes {
		newRel := path.Join(inputs.destRel, path.Base(n.rel))
		noop := sameRelPath(path.Dir(n.rel), inputs.destRel)
		mn := &moveNotePlan{source: n, newRel: newRel, noop: noop}
		plan.notes = append(plan.notes, mn)
		if !noop {
			refs = append(refs, targetNameRef{newRel: newRel, base: path.Base(n.rel), conflict: &mn.conflict})
		}
	}
	conflictSet := map[string]bool{}
	for _, r := range refs {
		if occupied(r.newRel) || library.IsAppPath(r.newRel) {
			*r.conflict = true
			conflictSet[r.newRel] = true
		}
	}
	byBase := map[string][]targetNameRef{}
	for _, r := range refs {
		key := strings.ToLower(r.base)
		byBase[key] = append(byBase[key], r)
	}
	for _, group := range byBase {
		if len(group) < 2 {
			continue
		}
		for _, r := range group {
			*r.conflict = true
			conflictSet[r.newRel] = true
		}
	}
	seenConflicts := map[string]bool{}
	addConflicts := func(rel string) {
		if conflictSet[rel] && !seenConflicts[rel] {
			seenConflicts[rel] = true
			plan.conflicts = append(plan.conflicts, rel)
		}
	}
	for _, f := range plan.folders {
		addConflicts(f.newRel)
	}
	for _, n := range plan.notes {
		addConflicts(n.newRel)
	}

	var folderMoves, noteMoves []pathPair
	for _, f := range plan.folders {
		if !f.noop {
			folderMoves = append(folderMoves, pathPair{from: f.source.rel, to: f.newRel})
		}
	}
	for _, n := range plan.notes {
		if !n.noop {
			noteMoves = append(noteMoves, pathPair{from: n.source.rel, to: n.newRel})
		}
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
	for _, f := range plan.folders {
		if f.noop {
			continue
		}
		for _, oldInner := range f.source.scan.noteRels {
			loaded, err := loadNoteAt(root, oldInner)
			if err != nil {
				return nil, err
			}
			if id, ok := indexed[oldInner]; ok && id != loaded.note.ID {
				return nil, errExternallyChanged
			}
			newInner := path.Join(f.newRel, relRest(oldInner, f.source.rel))
			body := loaded.note.Body
			inner := &moveInnerNote{oldRel: oldInner, newRel: newInner, loaded: loaded}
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
			inner.content = loaded.note
			inner.content.Body = body
			if body != loaded.note.Body || loaded.note.ID == note.DerivedID(oldInner) {
				out, err := note.Render(inner.content)
				if err != nil {
					return nil, err
				}
				inner.out = out
				inner.write = true
			}
			f.inner = append(f.inner, inner)
		}
	}
	for _, n := range plan.notes {
		n.content = n.source.loaded.note
		if n.noop {
			continue
		}
		body := n.source.loaded.note.Body
		rewritten, rerr := media.RewriteRefs(n.source.loaded.note.Body, n.source.rel, n.newRel, mapPath)
		if rerr != nil {
			if !errors.Is(rerr, media.ErrReferenceUnsafe) {
				return nil, rerr
			}
			n.unresolved = true
			plan.unresolved = append(plan.unresolved, n.source.rel)
		} else {
			body = rewritten
		}
		n.content.Body = body
		out, err := note.Render(n.content)
		if err != nil {
			return nil, err
		}
		n.out = out
	}

	var movedFolders []string
	skip := map[string]bool{}
	for _, f := range plan.folders {
		if !f.noop {
			movedFolders = append(movedFolders, f.source.rel)
		}
	}
	for _, n := range plan.notes {
		if !n.noop {
			skip[cleanRelSlash(n.source.rel)] = true
		}
	}
	if len(movedFolders) > 0 {
		refs, err := s.externalNotesReferencing(root, movedFolders, skip)
		if err != nil {
			return nil, err
		}
		plan.externalRefs = refs
	}
	return plan, nil
}

func (p *movePlan) precheck() PrecheckItemsData {
	data := PrecheckItemsData{Items: make([]PrecheckItem, 0, len(p.folders)+len(p.notes))}
	if len(p.conflicts) > 0 {
		data.Conflicts = append([]string(nil), p.conflicts...)
	}
	if len(p.externalRefs) > 0 {
		data.ReferencedBy = append([]string(nil), p.externalRefs...)
	}
	for _, f := range p.folders {
		target := f.newRel
		if f.noop {
			target = f.source.rel
		}
		item := PrecheckItem{Kind: "folder", Path: f.source.rel, Target: target, NoOp: f.noop, Conflict: f.conflict,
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
		target := n.newRel
		if n.noop {
			target = n.source.rel
		}
		item := PrecheckItem{Kind: "note", ID: n.source.id, Path: n.source.rel, Target: target, NoOp: n.noop, Conflict: n.conflict, Notes: 1}
		if n.unresolved {
			item.Unresolved = []string{n.source.rel}
		}
		data.Items = append(data.Items, item)
	}
	return data
}
