package service

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"go.uber.org/zap"

	"tangzhi/internal/library"
	"tangzhi/internal/logx"
	"tangzhi/internal/media"
	"tangzhi/internal/note"
	"tangzhi/internal/txn"
)

// DuplicateItemTarget 是一篇要复制的源笔记：id、路径与发起时的版本证据。
// 同一 id 不同 path 是两篇笔记；同一 id+path 的重复项证据一致时只复制一次。
type DuplicateItemTarget struct {
	ID        string `json:"id"`
	Path      string `json:"path"`
	BaseMTime int64  `json:"baseMtime"`
}

// DuplicateItemsInput 是 DuplicateItems 的入参：发起时的库代际与源笔记目标证据。
type DuplicateItemsInput struct {
	Gen   uint64                `json:"gen"`
	Items []DuplicateItemTarget `json:"items"`
}

// DuplicateItemsData 是 DuplicateItems 的返回数据：按请求顺序去重后每个源目标的副本。
type DuplicateItemsData struct {
	Notes []note.Note `json:"notes"`
}

// DuplicateItems 批量复制笔记：锁内先核验全部源目标，再逐篇生成新 id、标签与独立封面副本，
// 落在各自源笔记所在目录，全部新 md 与封面副本在同一个事务里提交；成功后才更新索引与监听基线。
func (s *Service) DuplicateItems(in DuplicateItemsInput) Result {
	return wrap("DuplicateItems", func() (any, error) { return s.duplicateItems(in) })
}

type duplicateCopy struct {
	srcID  string
	srcRel string
	loaded loadedNote
	newID  string
	cover  *media.File
}

type duplicatePlan struct {
	rel  string
	note note.Note
	out  []byte
}

func (s *Service) duplicateItems(in DuplicateItemsInput) (any, error) {
	tok := s.captureRoot()
	syncPoint("DuplicateItems:captured")
	s.saveMu.Lock()
	defer s.saveMu.Unlock()
	root, err := s.currentRootForToken(tok)
	if err != nil {
		return nil, err
	}
	if in.Gen == 0 || in.Gen != tok.gen {
		return nil, errStaleRoot
	}
	if len(in.Items) == 0 {
		return nil, errNoteNotFound
	}
	// 同一 id+path 重复提交只复制一次；证据不一致说明调用方手里的目标已不成立，按目标失效拒绝。
	seenTargets := make(map[string]int64, len(in.Items))
	usedIDs := make(map[string]bool, len(in.Items))
	copies := make([]duplicateCopy, 0, len(in.Items))
	for _, it := range in.Items {
		key := it.ID + "\x00" + it.Path
		if base, ok := seenTargets[key]; ok {
			if base != it.BaseMTime {
				return nil, errNoteNotFound
			}
			continue
		}
		seenTargets[key] = it.BaseMTime
		_, rel, err := s.resolveNoteTarget(tok, in.Gen, it.ID, it.Path)
		if err != nil {
			return nil, err
		}
		if err := requireBaseMTime(it.BaseMTime); err != nil {
			return nil, err
		}
		loaded, err := loadNote(root, rel, it.ID)
		if err != nil {
			return nil, err
		}
		if loaded.info.ModTime().UnixMilli() != it.BaseMTime {
			return nil, errExternallyChanged
		}
		newID, err := s.freshUntakenID(usedIDs)
		if err != nil {
			return nil, err
		}
		usedIDs[newID] = true
		copied := duplicateCopy{srcID: it.ID, srcRel: rel, loaded: loaded, newID: newID}
		// 只把应用自己的库内封面复制成新 id 的独立副本；用户外部图片仍只是被引用，不复制成封面。
		if loaded.note.Cover != "" && media.OwnsCover(it.ID, loaded.note.Cover) {
			if f, ok := copyCover(root, newID, loaded.note.Cover); ok {
				copied.cover = &f
			}
		}
		copies = append(copies, copied)
	}

	at := s.now()
	var lastErr error
	for attempt := 0; attempt < 5; attempt++ {
		if attempt > 0 {
			if err := verifyDuplicateSources(root, copies); err != nil {
				return nil, err
			}
			for i := range copies {
				if copies[i].cover != nil {
					fresh := media.Reroll(media.Cover, copies[i].newID, *copies[i].cover)
					copies[i].cover = &fresh
				}
			}
		}
		plans, err := planDuplicateCopies(root, copies, at)
		if err != nil {
			return nil, err
		}
		tx := txn.Begin(root)
		for i := range copies {
			if copies[i].cover != nil {
				coverDir := filepath.Join(root, filepath.FromSlash(path.Dir(copies[i].cover.Rel)))
				if err := os.MkdirAll(coverDir, 0o755); err != nil {
					return nil, writeError(err)
				}
				tx.PutNew(copies[i].cover.Rel, copies[i].cover.Data)
			}
			tx.PutNew(plans[i].rel, plans[i].out)
		}
		syncPoint("DuplicateItems:before-commit")
		superseded, mtimes, err := tx.Commit()
		if err != nil {
			if errors.Is(err, fs.ErrExist) && !errors.Is(err, txn.ErrRollbackFailed) {
				lastErr = err
				continue
			}
			return nil, err
		}
		dropSuperseded(superseded)
		notes := make([]note.Note, 0, len(plans))
		for i := range plans {
			p := &plans[i]
			c := &copies[i]
			n := p.note
			n.Title, n.Path, n.MTime = note.Title(p.rel), p.rel, mtimes[p.rel]
			s.addPath(root, c.newID, p.rel)
			s.rememberOwn(root, p.rel, n, len(p.out))
			logx.For(logx.Store).Debug("Duplicated", zap.String("id", n.ID), zap.String("path", p.rel), zap.Int("size", len(p.out)))
			notes = append(notes, n)
		}
		return DuplicateItemsData{Notes: notes}, nil
	}
	if lastErr != nil {
		// 五轮都被外部同名占住时没有留下任何效果；按事务已完整回退报告，可直接重试。
		return nil, fmt.Errorf("%w: %w", txn.ErrRolledBack, lastErr)
	}
	return nil, errNameTaken
}

// freshUntakenID 在索引之外再避开同批已占用的新 id，防止同一批副本共用身份与封面归属。
func (s *Service) freshUntakenID(used map[string]bool) (string, error) {
	for range 5 {
		id, err := s.freshID()
		if err != nil {
			return "", err
		}
		if !used[id] {
			return id, nil
		}
	}
	return "", errIDExhausted
}

// verifyDuplicateSources 在事务冲突重试前重读全部源文件，任一不再是读取时的身份、版本或内容就整体拒绝。
func verifyDuplicateSources(root string, copies []duplicateCopy) error {
	for i := range copies {
		c := &copies[i]
		cur, err := loadNote(root, c.srcRel, c.srcID)
		if err != nil {
			return err
		}
		if !os.SameFile(c.loaded.info, cur.info) || !sameFileVersion(c.loaded.info, cur.info) ||
			cur.sum != c.loaded.sum || !sameNoteContent(cur.note, c.loaded.note) {
			return errExternallyChanged
		}
	}
	return nil
}

// planDuplicateCopies 按源目录当前目录项与批内已计划路径重名规则选名并渲染副本；只读，不写盘。
func planDuplicateCopies(root string, copies []duplicateCopy, at time.Time) ([]duplicatePlan, error) {
	plans := make([]duplicatePlan, len(copies))
	planned := make(map[string]bool, len(copies))
	takenDirs := make(map[string]func(string) bool)
	for i := range copies {
		c := &copies[i]
		dir := path.Dir(c.srcRel)
		listed, ok := takenDirs[dir]
		if !ok {
			var err error
			listed, err = library.TakenIn(root, dir)
			if err != nil {
				return nil, readError(err)
			}
			takenDirs[dir] = listed
		}
		stem := c.loaded.note.Title
		occupied := func(candidate string) bool {
			return listed(candidate) || planned[strings.ToLower(candidate)]
		}
		rel := note.FileRel(path.Join(dir, stem+".md"), stem, occupied)
		planned[strings.ToLower(rel)] = true
		n := note.Note{
			Meta: note.Meta{ID: c.newID, Tags: slices.Clone(c.loaded.note.Tags), Created: at, Updated: at},
			Body: c.loaded.note.Body,
		}
		if n.Tags == nil {
			n.Tags = []string{}
		}
		if c.cover != nil {
			n.Cover = c.cover.Rel
		}
		out, err := note.Render(n)
		if err != nil {
			return nil, err
		}
		plans[i] = duplicatePlan{rel: rel, note: n, out: out}
	}
	return plans, nil
}
