package service

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"

	"go.uber.org/zap"

	"tangzhi/internal/atomic"
	"tangzhi/internal/library"
	"tangzhi/internal/logx"
	"tangzhi/internal/media"
	"tangzhi/internal/txn"
)

// coverReferencedElsewhere 检查当前索引里除 ownerPath 外是否还有笔记引用 coverRel。
// 调用方持 saveMu；根对不上时按仍被引用处理，宁可留下封面也不误回收共享文件。
func (s *Service) coverReferencedElsewhere(root, ownerPath, coverRel string) bool {
	coverRel = strings.ReplaceAll(coverRel, `\`, "/")
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.root == nil || *s.root != root {
		return true
	}
	for p, n := range s.seen {
		if p == ownerPath {
			continue
		}
		if strings.ReplaceAll(n.Cover, `\`, "/") == coverRel {
			return true
		}
	}
	return false
}

func restoreCoverAfterAbort(id, coverRel, coverTrashed, coverFull string, cause error, log *zap.Logger) error {
	if rerr := atomic.PlaceNew(coverTrashed, coverFull); rerr != nil {
		log.Warn("DeletePartial", zap.String("id", id), zap.String("path", coverRel), logx.SysCode(rerr))
		return errors.Join(cause, fmt.Errorf("%w: cover kept at recoverable location: %w", errRestoreFailed, rerr))
	}
	return cause
}

func abortCoverTrash(id, coverRel, coverTrashed, coverFull string, verr error, log *zap.Logger) error {
	cause := fmt.Errorf("%w: trashed cover does not match verified target: %w", errExternallyChanged, verr)
	return restoreCoverAfterAbort(id, coverRel, coverTrashed, coverFull, cause, log)
}

func abortNoteTrash(id, rel, full, noteTrashed string, verr error, coverMoved bool, coverRel, coverTrashed, coverFull string, log *zap.Logger) error {
	base := fmt.Errorf("%w: trashed note does not match verified target: %w", errExternallyChanged, verr)
	restored := true
	errs := []error{base}
	if rerr := atomic.PlaceNew(noteTrashed, full); rerr != nil {
		restored = false
		log.Warn("DeletePartial", zap.String("id", id), zap.String("path", rel), logx.SysCode(rerr))
		errs = append(errs, fmt.Errorf("%w: note kept at recoverable location: %w", errRestoreFailed, rerr))
	}
	if coverMoved {
		if rerr := atomic.PlaceNew(coverTrashed, coverFull); rerr != nil {
			restored = false
			log.Warn("DeletePartial", zap.String("id", id), zap.String("path", coverRel), logx.SysCode(rerr))
			errs = append(errs, fmt.Errorf("%w: cover kept at recoverable location: %w", errRestoreFailed, rerr))
		}
	}
	if !restored {
		return errors.Join(errs...)
	}
	return base
}

// del 让 md 与自己的封面各进一次回收站；封面先走，md 失败时把封面无覆盖地挪回来。
// 外部路径的封面不碰：那不是应用写的。
func (s *Service) del(in NoteRefInput) (any, error) {
	tok := s.captureRoot()
	syncPoint("Delete:captured")
	s.saveMu.Lock()
	defer s.saveMu.Unlock()
	root, rel, err := s.resolveNoteTarget(tok, in.Gen, in.ID, in.Path)
	if errors.Is(err, errNoRoot) {
		return nil, library.ErrUnavailable
	}
	if err != nil {
		return nil, err
	}
	if err := requireBaseMTime(in.BaseMTime); err != nil {
		return nil, err
	}
	id := in.ID
	loaded, err := loadNote(root, rel, id)
	if err != nil {
		return nil, err
	}
	if loaded.info.ModTime().UnixMilli() != in.BaseMTime {
		return nil, errExternallyChanged
	}
	n := loaded.note
	full := filepath.Join(root, filepath.FromSlash(rel))
	log := logx.For(logx.Store)
	var coverFull, coverRel, coverTrashed string
	var coverSnap *fileSnapshot
	coverMoved := false
	// 同 id 的另一份文件仍引用这张封面时只删当前笔记，最后一份引用消失才回收封面。
	if n.Cover != "" && media.OwnsCover(id, n.Cover) && !s.coverReferencedElsewhere(root, rel, n.Cover) {
		coverRel = strings.ReplaceAll(n.Cover, `\`, "/")
		if !filepath.IsLocal(filepath.FromSlash(coverRel)) {
			return nil, fmt.Errorf("%w: cover path is not inside the root", errTrashFailed)
		}
		coverFull = filepath.Join(root, filepath.FromSlash(coverRel))
		// 同名目录是用户的东西，不往回收站送；只处理文件。
		switch coverInfo, err := os.Lstat(coverFull); {
		case err == nil && !coverInfo.IsDir():
			snap, serr := snapshotFile(coverFull)
			if serr != nil {
				if errors.Is(serr, fs.ErrNotExist) {
					break
				}
				if errors.Is(serr, errExternallyChanged) {
					return nil, errExternallyChanged
				}
				return nil, readError(serr)
			}
			if err := checkLoaded(full, loaded); err != nil {
				return nil, err
			}
			missing, cerr := checkCoverSnapshot(coverFull, snap)
			if cerr != nil {
				return nil, cerr
			}
			if missing {
				break
			}
			coverSnap = &snap
		case err != nil && !errors.Is(err, fs.ErrNotExist):
			// 认不出封面在不在就先别删 md：md 删了封面还在，回滚不了。
			return nil, fmt.Errorf("%w: %w", errTrashFailed, err)
		}
	}
	if coverSnap != nil {
		// 最后核对后到回收之间的窗口由回收后的对象复核兜底；替换文件会被无覆盖放回原位。
		syncPoint("Delete:before-trash-cover")
		info, lerr := os.Lstat(coverFull)
		switch {
		case errors.Is(lerr, fs.ErrNotExist):
			log.Debug("CoverMissing", zap.String("id", id), zap.String("path", coverRel))
			coverSnap = nil
		case lerr != nil:
			return nil, readError(lerr)
		case info.IsDir():
			return nil, errExternallyChanged
		default:
			to, err := trashItem(coverFull)
			if err != nil {
				if _, lerr := os.Lstat(coverFull); errors.Is(lerr, fs.ErrNotExist) {
					log.Debug("CoverMissing", zap.String("id", id), zap.String("path", coverRel))
					coverSnap = nil
				} else {
					return nil, fmt.Errorf("%w: %w", errTrashFailed, err)
				}
				break
			}
			coverTrashed, coverMoved = to, true
			log.Debug("TrashedCover", zap.String("id", id), zap.String("path", coverRel))
			if verr := verifyPathContent(coverTrashed, coverSnap.info, coverSnap.sum); verr != nil {
				return nil, abortCoverTrash(id, coverRel, coverTrashed, coverFull, verr, log)
			}
		}
	}
	// 回收替身只能收到已核验的目标；封面处理后正文若被外部换过，不送错文件。
	if err := checkLoaded(full, loaded); err != nil {
		if coverMoved {
			return nil, restoreCoverAfterAbort(id, coverRel, coverTrashed, coverFull, err, log)
		}
		return nil, err
	}
	syncPoint("Delete:before-trash-note")
	noteTrashed, err := trashItem(full)
	if err != nil {
		cause := fmt.Errorf("%w: %w", errTrashFailed, err)
		if coverMoved {
			return nil, restoreCoverAfterAbort(id, coverRel, coverTrashed, coverFull, cause, log)
		}
		return nil, cause
	}
	if verr := verifyPathContent(noteTrashed, loaded.info, txn.Sum(loaded.data)); verr != nil {
		return nil, abortNoteTrash(id, rel, full, noteTrashed, verr, coverMoved, coverRel, coverTrashed, coverFull, log)
	}
	s.dropPath(root, id, rel)
	s.forgetOwn(root, rel)
	log.Debug("Deleted", zap.String("id", id), zap.String("path", rel), zap.Int("size", len(loaded.data)))
	return nil, nil
}
