package service

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"time"

	"go.uber.org/zap"

	"tangzhi/internal/atomic"
	"tangzhi/internal/library"
	"tangzhi/internal/logx"
	"tangzhi/internal/media"
	"tangzhi/internal/note"
	"tangzhi/internal/tags"
	"tangzhi/internal/txn"
)

// DeleteItemTarget 是要删除的一个对象：笔记用 id、路径与发起时的版本证据；
// 文件夹用 kind="folder"、库根相对路径与确认时的内容指纹。
// 同一 id 不同 path 是两篇笔记；同一 id+path 的重复项由 DeleteItems 归并，证据不一致按目标失效拒绝。
type DeleteItemTarget struct {
	Kind        string `json:"kind,omitempty"`
	ID          string `json:"id,omitempty"`
	Path        string `json:"path"`
	BaseMTime   int64  `json:"baseMtime,omitzero"`
	Fingerprint string `json:"fingerprint,omitempty"`
}

// DeleteItemsInput 是 DeleteItems 的入参：发起时的库代际与要删除的笔记/文件夹目标证据。
// 文件夹项先处理；夹内笔记与子文件夹随最上层目录一起处理，不重复回收。
type DeleteItemsInput struct {
	Gen   uint64             `json:"gen"`
	Items []DeleteItemTarget `json:"items"`
}

// DeletedItem 是已移入回收站的一个对象：笔记带 id 与 path，文件夹 kind="folder" 且 id 为空、path 是目录相对路径。
type DeletedItem struct {
	ID   string `json:"id"`
	Path string `json:"path"`
	Kind string `json:"kind,omitempty"`
}

// DeleteItemsData 是 DeleteItems 的返回数据：按处理顺序去重后的已删对象（文件夹在前，笔记在后）。
type DeleteItemsData struct {
	Deleted []DeletedItem `json:"deleted"`
}

// restoreFailedError 让 2008 的 detail 带上没能放回原位的相对路径；
// convert.go 的 detailOf 只读识别它，不改变既有错误码映射。
type restoreFailedError struct {
	err    error
	detail string
}

func (e *restoreFailedError) Error() string { return e.err.Error() }
func (e *restoreFailedError) Unwrap() error { return e.err }

// DeleteItems 批量删除笔记与文件夹，走系统回收站：锁内先全部核验，再逐项回收并复核；
// 文件夹回收一次后复核内容结构，成功后才清掉夹内笔记映射与监听基线；中途失败把已回收对象无覆盖放回。
func (s *Service) DeleteItems(in DeleteItemsInput) Result {
	return wrap("DeleteItems", func() (any, error) { return s.deleteItems(in) })
}

type deleteTarget struct {
	id     string
	rel    string
	loaded loadedNote
}

type trashRecord struct {
	id    string
	rel   string
	full  string
	trash string
}

func (s *Service) deleteItems(in DeleteItemsInput) (any, error) {
	tok := s.captureRoot()
	syncPoint("DeleteItems:captured")
	s.saveMu.Lock()
	defer s.saveMu.Unlock()
	root, err := s.currentRootForToken(tok)
	if err != nil {
		return nil, err
	}
	if in.Gen == 0 || in.Gen != tok.gen {
		return nil, errStaleRoot
	}

	var folderInputs, noteInputs []DeleteItemTarget
	for _, it := range in.Items {
		isFolder, err := classifyDeleteTarget(it)
		if err != nil {
			return nil, err
		}
		if isFolder {
			folderInputs = append(folderInputs, it)
		} else {
			noteInputs = append(noteInputs, it)
		}
	}

	// 文件夹项先逐项解析与核验；同一目录重复证据一致归并、不一致按目标失效拒绝。
	seenFolders := make(map[string]string, len(folderInputs))
	var allFolders []folderDeleteTarget
	for _, it := range folderInputs {
		rel, full, err := resolveFolderNoLink(root, it.Path)
		if err != nil {
			return nil, folderPathError(it.Path, err)
		}
		if fp, ok := seenFolders[rel]; ok {
			if fp != it.Fingerprint {
				return nil, errNoteNotFound
			}
			continue
		}
		seenFolders[rel] = it.Fingerprint
		scan, err := scanFolder(full, rel)
		if err != nil {
			return nil, folderScanError(rel, err)
		}
		if scan.fingerprint != it.Fingerprint {
			return nil, withDetail(errExternallyChanged, rel)
		}
		allFolders = append(allFolders, folderDeleteTarget{rel: rel, full: full, fingerprint: it.Fingerprint, scan: scan})
	}

	// 文件夹项父子同时选中只处理最上层；子目录已在父目录里，不重复回收也不单独报告。
	var folders []folderDeleteTarget
	for i := range allFolders {
		nested := false
		for j := range allFolders {
			if i != j && pathWithinFolder(allFolders[i].rel, allFolders[j].rel) {
				nested = true
				break
			}
		}
		if !nested {
			folders = append(folders, allFolders[i])
		}
	}
	deleting := make(map[string]bool, len(in.Items))
	for i := range folders {
		for _, rel := range folders[i].scan.noteRels {
			deleting[rel] = true
		}
	}

	// 笔记项：同一 id+path 重复归并、证据不一致拒绝；位于已回收文件夹内的笔记随文件夹一起处理，不再单独核验或回收。
	seenNotes := make(map[string]int64, len(noteInputs))
	var targets []deleteTarget
	for _, it := range noteInputs {
		key := it.ID + "\x00" + it.Path
		if base, ok := seenNotes[key]; ok {
			if base != it.BaseMTime {
				return nil, errNoteNotFound
			}
			continue
		}
		seenNotes[key] = it.BaseMTime
		if noteInsideFolders(it.Path, folders) {
			continue
		}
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
		targets = append(targets, deleteTarget{id: it.ID, rel: rel, loaded: loaded})
		deleting[rel] = true
	}

	log := logx.For(logx.Store)
	var trashed []trashRecord
	// rollback 逆序无覆盖放回已回收对象；全部放回成功按 2007 报告，
	// 任一放不回则保留回收位置并带出未放回对象的相对路径（2008）。
	rollback := func(cause error) error {
		if len(trashed) == 0 {
			return cause
		}
		var failed []string
		errsList := []error{cause}
		for i := len(trashed) - 1; i >= 0; i-- {
			rec := trashed[i]
			if rerr := atomic.PlaceNew(rec.trash, rec.full); rerr != nil {
				failed = append(failed, rec.rel)
				log.Warn("DeletePartial", zap.String("id", rec.id), zap.String("path", rec.rel), logx.SysCode(rerr))
				errsList = append(errsList, fmt.Errorf("%w: %s kept at recoverable location: %w", errRestoreFailed, rec.rel, rerr))
			}
		}
		if len(failed) > 0 {
			return &restoreFailedError{err: errors.Join(errsList...), detail: strings.Join(failed, "\n")}
		}
		return txn.ErrRolledBack
	}

	// 文件夹先回收：整个目录只回收一次，回收后复核原位置已空出且回收目录的内容结构未变。
	for i := range folders {
		f := &folders[i]
		syncPoint("DeleteItems:before-trash-folder")
		cur, err := scanFolder(f.full, f.rel)
		if err != nil {
			return nil, rollback(folderScanError(f.rel, err))
		}
		if cur.fingerprint != f.fingerprint {
			return nil, rollback(withDetail(errExternallyChanged, f.rel))
		}
		folderTrashed, terr := trashItem(f.full)
		if terr != nil {
			return nil, rollback(fmt.Errorf("%w: %w", errTrashFailed, terr))
		}
		trashed = append(trashed, trashRecord{rel: f.rel, full: f.full, trash: folderTrashed})
		if _, serr := os.Lstat(f.full); !errors.Is(serr, fs.ErrNotExist) {
			if serr == nil {
				return nil, rollback(withDetail(errExternallyChanged, f.rel))
			}
			return nil, rollback(readError(serr))
		}
		trashedScan, verr := scanFolder(folderTrashed, f.rel)
		if verr != nil {
			log.Warn("DeleteVerify", zap.String("path", f.rel), logx.SysCode(verr))
			return nil, rollback(withDetail(errExternallyChanged, f.rel))
		}
		if trashedScan.tree != cur.tree {
			return nil, rollback(withDetail(errExternallyChanged, f.rel))
		}
	}

	handledCovers := map[string]bool{}
	for i := range targets {
		t := &targets[i]
		full := filepath.Join(root, filepath.FromSlash(t.rel))
		n := t.loaded.note
		var coverFull, coverRel, coverTrashed string
		var coverSnap *fileSnapshot
		// 同 id 的另一份文件仍引用这张封面时不回收；批内多篇共享的封面只在第一篇处理一次。
		if n.Cover != "" && media.OwnsCover(t.id, n.Cover) && !s.coverReferencedOutsideBatch(root, n.Cover, deleting) {
			coverRel = strings.ReplaceAll(n.Cover, `\`, "/")
			if handledCovers[coverRel] {
				coverRel = ""
			} else if !filepath.IsLocal(filepath.FromSlash(coverRel)) {
				return nil, rollback(fmt.Errorf("%w: cover path is not inside the root", errTrashFailed))
			} else {
				handledCovers[coverRel] = true
				coverFull = filepath.Join(root, filepath.FromSlash(coverRel))
				// 同名目录是用户的东西，不往回收站送；只处理文件。
				switch coverInfo, lerr := os.Lstat(coverFull); {
				case lerr == nil && !coverInfo.IsDir():
					snap, serr := snapshotFile(coverFull)
					if serr != nil {
						if errors.Is(serr, fs.ErrNotExist) {
							break
						}
						if errors.Is(serr, errExternallyChanged) {
							return nil, rollback(errExternallyChanged)
						}
						return nil, rollback(readError(serr))
					}
					if err := checkLoaded(full, t.loaded); err != nil {
						return nil, rollback(err)
					}
					missing, cerr := checkCoverSnapshot(coverFull, snap)
					if cerr != nil {
						return nil, rollback(cerr)
					}
					if missing {
						break
					}
					coverSnap = &snap
				case lerr != nil && !errors.Is(lerr, fs.ErrNotExist):
					// 认不出封面在不在就先别删 md：md 删了封面还在，回滚不了。
					return nil, rollback(fmt.Errorf("%w: %w", errTrashFailed, lerr))
				}
			}
		}
		if coverSnap != nil {
			// 最后核对后到回收之间的窗口由回收后的对象复核兜底；替换文件会被无覆盖放回原位。
			syncPoint("DeleteItems:before-trash-cover")
			info, lerr := os.Lstat(coverFull)
			switch {
			case errors.Is(lerr, fs.ErrNotExist):
				log.Debug("CoverMissing", zap.String("id", t.id), zap.String("path", coverRel))
				coverSnap = nil
			case lerr != nil:
				return nil, rollback(readError(lerr))
			case info.IsDir():
				return nil, rollback(errExternallyChanged)
			default:
				to, terr := trashItem(coverFull)
				if terr != nil {
					if _, statErr := os.Lstat(coverFull); errors.Is(statErr, fs.ErrNotExist) {
						log.Debug("CoverMissing", zap.String("id", t.id), zap.String("path", coverRel))
						coverSnap = nil
					} else {
						return nil, rollback(fmt.Errorf("%w: %w", errTrashFailed, terr))
					}
					break
				}
				coverTrashed = to
				trashed = append(trashed, trashRecord{id: t.id, rel: coverRel, full: coverFull, trash: coverTrashed})
				log.Debug("TrashedCover", zap.String("id", t.id), zap.String("path", coverRel))
				if verr := verifyPathContent(coverTrashed, coverSnap.info, coverSnap.sum); verr != nil {
					return nil, rollback(fmt.Errorf("%w: trashed cover does not match verified target: %w", errExternallyChanged, verr))
				}
			}
		}
		// 回收替身只能收到已核验的目标；正文在封面处理后若被外部换过，不送错文件。
		if err := checkLoaded(full, t.loaded); err != nil {
			return nil, rollback(err)
		}
		syncPoint("DeleteItems:before-trash-note")
		noteTrashed, terr := trashItem(full)
		if terr != nil {
			return nil, rollback(fmt.Errorf("%w: %w", errTrashFailed, terr))
		}
		trashed = append(trashed, trashRecord{id: t.id, rel: t.rel, full: full, trash: noteTrashed})
		if verr := verifyPathContent(noteTrashed, t.loaded.info, txn.Sum(t.loaded.data)); verr != nil {
			return nil, rollback(fmt.Errorf("%w: trashed note does not match verified target: %w", errExternallyChanged, verr))
		}
	}

	deleted := make([]DeletedItem, 0, len(folders)+len(targets))
	for i := range folders {
		f := &folders[i]
		s.cleanupDeletedFolder(root, f.rel, f.scan.noteRels)
		log.Debug("DeletedFolder", zap.String("path", f.rel), zap.Int("notes", f.scan.notes), zap.Int("files", f.scan.otherFiles))
		deleted = append(deleted, DeletedItem{Path: f.rel, Kind: "folder"})
	}
	for i := range targets {
		t := &targets[i]
		s.dropPath(root, t.id, t.rel)
		s.forgetOwn(root, t.rel)
		log.Debug("Deleted", zap.String("id", t.id), zap.String("path", t.rel), zap.Int("size", len(t.loaded.data)))
		deleted = append(deleted, DeletedItem{ID: t.id, Path: t.rel})
	}
	return DeleteItemsData{Deleted: deleted}, nil
}

// classifyDeleteTarget 区分笔记与文件夹项并核对各字段形状；字段越权或混合按目标失效拒绝。
func classifyDeleteTarget(it DeleteItemTarget) (bool, error) {
	switch it.Kind {
	case "", "note":
		if it.ID == "" || it.Path == "" || it.BaseMTime <= 0 || it.Fingerprint != "" {
			return false, errNoteNotFound
		}
		return false, nil
	case "folder":
		if it.Path == "" || it.Fingerprint == "" || it.ID != "" || it.BaseMTime != 0 {
			return false, errNoteNotFound
		}
		return true, nil
	default:
		return false, errNoteNotFound
	}
}

type folderDeleteTarget struct {
	rel         string
	full        string
	fingerprint string
	scan        folderScan
}

func cleanRelSlash(rel string) string {
	clean := path.Clean(strings.ReplaceAll(rel, `\`, "/"))
	if clean == "." {
		return ""
	}
	return clean
}

// pathWithinFolder 按目录段判断 child 是否位于 folder 内；工作平台是 Windows，段名按大小写不敏感比较。
func pathWithinFolder(child, folder string) bool {
	c := strings.Split(cleanRelSlash(child), "/")
	f := strings.Split(cleanRelSlash(folder), "/")
	if f[0] == "" || len(c) <= len(f) {
		return false
	}
	for i := range f {
		if runtime.GOOS == "windows" {
			if !strings.EqualFold(c[i], f[i]) {
				return false
			}
		} else if c[i] != f[i] {
			return false
		}
	}
	return true
}

func noteInsideFolders(notePath string, folders []folderDeleteTarget) bool {
	clean := cleanRelSlash(notePath)
	if clean == "" || !filepath.IsLocal(filepath.FromSlash(clean)) {
		return false
	}
	for i := range folders {
		if pathWithinFolder(clean, folders[i].rel) {
			return true
		}
	}
	return false
}

// cleanupDeletedFolder 在整个请求成功后清掉夹内笔记的索引、当前副本与监听基线。
// 调用方持 saveMu；路径包含关系按目录段判断，夹内所有扫描到的 .md 与索引中的路径都清掉。
func (s *Service) cleanupDeletedFolder(root, folderRel string, scannedNotes []string) {
	type indexedPath struct{ id, rel string }
	var indexed []indexedPath
	rels := make(map[string]bool)
	s.mu.Lock()
	if s.root != nil && *s.root == root {
		for id, paths := range s.paths {
			for _, rel := range paths {
				if pathWithinFolder(rel, folderRel) {
					indexed = append(indexed, indexedPath{id: id, rel: rel})
					rels[rel] = true
				}
			}
		}
		for rel := range s.seen {
			if pathWithinFolder(rel, folderRel) {
				rels[rel] = true
			}
		}
	}
	s.mu.Unlock()
	for _, rel := range scannedNotes {
		rels[rel] = true
	}
	for _, item := range indexed {
		s.dropPath(root, item.id, item.rel)
	}
	all := make([]string, 0, len(rels))
	for rel := range rels {
		all = append(all, rel)
	}
	slices.Sort(all)
	for _, rel := range all {
		s.forgetOwn(root, rel)
	}
}

// coverReferencedOutsideBatch 检查索引里是否有不在本次删除集合中的笔记仍引用 coverRel。
// 调用方持 saveMu；根对不上时按仍被引用处理，宁可留下封面也不误回收共享文件。
func (s *Service) coverReferencedOutsideBatch(root, coverRel string, deleting map[string]bool) bool {
	coverRel = strings.ReplaceAll(coverRel, `\`, "/")
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.root == nil || *s.root != root {
		return true
	}
	for p, n := range s.seen {
		if deleting[p] {
			continue
		}
		if strings.ReplaceAll(n.Cover, `\`, "/") == coverRel {
			return true
		}
	}
	return false
}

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

// CreateInInput 是 CreateIn 的入参：目标目录（库根相对路径，空串或 "." 表示库根）与新建笔记的字段。
// 校验与 Create 相同，只要求 Gen；Dir 必须存在且不是应用内部目录。
type CreateInInput struct {
	Dir   string      `json:"dir"`
	Title *string     `json:"title,omitempty"`
	Tags  *[]string   `json:"tags,omitempty"`
	Cover *CoverInput `json:"cover,omitempty"`
	Body  *string     `json:"body,omitempty"`
	Gen   uint64      `json:"gen"`
}

// CreateIn 在指定目录新建笔记：校验、重名规则与 writeNew 流程同 Create，不改 Create 的入参和语义。
func (s *Service) CreateIn(in CreateInInput) Result {
	return wrap("CreateIn", func() (any, error) { return s.createIn(in) })
}

func (s *Service) createIn(in CreateInInput) (any, error) {
	tok := s.captureRoot()
	syncPoint("CreateIn:captured")
	if in.Title == nil {
		return nil, note.ErrTitleEmpty
	}
	stem, err := note.CleanTitle(*in.Title)
	if err != nil {
		return nil, err
	}
	cleaned := []string{}
	if in.Tags != nil {
		cleaned, err = tags.Clean(*in.Tags)
		if err != nil {
			return nil, err
		}
	}
	coverSrc, err := coverBytes(in.Cover)
	if err != nil {
		return nil, err
	}
	body := ""
	if in.Body != nil {
		body = *in.Body
	}

	s.saveMu.Lock()
	defer s.saveMu.Unlock()
	root, err := s.currentRootForToken(tok)
	if err != nil {
		return nil, err
	}
	if in.Gen == 0 || in.Gen != tok.gen {
		return nil, errStaleRoot
	}
	dir, _, err := resolveDir(root, in.Dir)
	if err != nil {
		return nil, err
	}
	id, err := s.freshID()
	if err != nil {
		return nil, err
	}
	at := s.now()
	n := note.Note{Meta: note.Meta{ID: id, Tags: cleaned, Created: at, Updated: at}, Body: body}
	var cover *media.File
	if coverSrc != nil {
		f, err := media.Prepare(media.Cover, id, coverSrc, at)
		if err != nil {
			return nil, err
		}
		cover = &f
	}
	return s.writeNew(root, dir, stem, "CreatedIn", n, cover, nil)
}
