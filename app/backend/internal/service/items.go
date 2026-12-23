package service

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"runtime"
	"strings"

	"go.uber.org/zap"

	"tangzhi/internal/atomic"
	"tangzhi/internal/logx"
	"tangzhi/internal/media"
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
