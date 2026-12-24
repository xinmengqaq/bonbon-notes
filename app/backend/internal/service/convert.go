package service

import (
	"errors"
	"io/fs"
	"os"
	"strconv"
	"syscall"

	"tangzhi/internal/atomic"
	"tangzhi/internal/boot"
	"tangzhi/internal/errs"
	"tangzhi/internal/library"
	"tangzhi/internal/media"
	"tangzhi/internal/note"
	"tangzhi/internal/projects"
	"tangzhi/internal/settings"
	"tangzhi/internal/tags"
	"tangzhi/internal/txn"
)

// codeOf 在一处把领域错误值换成码；领域包只报自己的错误值。
func codeOf(err error) errs.Code {
	var (
		wrote   *atomic.Error
		renamed *os.LinkError
		taken   *nameTakenError
	)
	switch {
	// 回滚失败意味着磁盘状态不确定：同一错误里还包着外部变更、读取或回收站失败时也报 2008。
	case errors.Is(err, errRestoreFailed), errors.Is(err, txn.ErrRollbackFailed):
		return errs.RollbackFailed
	case errors.Is(err, errNoteNotFound), errors.Is(err, errStaleRoot), errors.Is(err, errNoRoot):
		return errs.NoteNotFound
	case errors.Is(err, note.ErrTitleEmpty):
		return errs.TitleEmpty
	case errors.Is(err, note.ErrTitleTooLong):
		return errs.TitleTooLong
	case errors.Is(err, tags.ErrTooLong), errors.Is(err, tags.ErrInvalid), errors.Is(err, errMetaBodyRejected):
		return errs.MetaInvalid
	case errors.As(err, &taken):
		return errs.NameTaken
	case errors.Is(err, errUnsafeItem):
		return errs.UnsafeItem
	case errors.Is(err, media.ErrReferenceUnsafe):
		return errs.UnsafeReference
	case errors.Is(err, media.ErrUnsupported):
		return errs.ImageUnsupported
	case errors.Is(err, media.ErrDecode), errors.Is(err, errBadImageData):
		return errs.ImageDecodeFailed
	case errors.Is(err, errExternallyChanged), errors.Is(err, txn.ErrTargetChanged):
		return errs.ExternallyChanged
	case errors.Is(err, errReadNote):
		return errs.ReadFailed
	// 回收站失败的底层错误可能是权限或系统码，但它对用户都是「平台没做到」，统一 5002。
	case errors.Is(err, errTrashFailed):
		return errs.PlatformFailed
	case errors.Is(err, errExternalURL), errors.Is(err, errExternalOpen):
		return errs.LinkOpenFailed
	case errors.Is(err, errUpdateTarget), errors.Is(err, errUpdateDownload), errors.Is(err, errUpdateBusy):
		return errs.DownloadFailed
	case errors.Is(err, errUpdateInstaller):
		return errs.InstallerOpenFailed
	case errors.Is(err, boot.ErrNotWritable):
		return errs.RootNotWritable
	case errors.Is(err, boot.ErrCorrupted):
		return errs.ConfigCorrupted
	case errors.Is(err, boot.ErrBackupFailed), errors.Is(err, boot.ErrSaveConfig):
		return errs.WriteFailed
	case errors.Is(err, projects.ErrRead):
		return errs.ProjectsRead
	case errors.Is(err, projects.ErrChanged):
		return errs.ProjectChanged
	case errors.Is(err, projects.ErrDuplicate):
		return errs.ProjectDuplicate
	case errors.Is(err, projects.ErrWrite):
		return errs.ProjectsWrite
	case errors.Is(err, settings.ErrInvalidTheme), errors.Is(err, settings.ErrInvalidCodeBlock), errors.Is(err, settings.ErrInvalidEditorWidth):
		return errs.SettingsInvalid
	case errors.Is(err, library.ErrUnavailable):
		return errs.ReadFailed
	case errors.Is(err, txn.ErrRolledBack):
		return errs.TxnFailed
	case errors.Is(err, errDialog):
		return errs.DialogFailed
	case errors.Is(err, fs.ErrPermission):
		return errs.StoreNotWritable
	case diskFull(err):
		return errs.DiskFull
	case errors.Is(err, errWrite), errors.As(err, &wrote), errors.As(err, &renamed):
		return errs.WriteFailed
	}
	return errs.CodeGeneric
}

// Windows 的磁盘满不映射成 ENOSPC，得单独认 112 和 39。
func diskFull(err error) bool {
	var n syscall.Errno
	return errors.Is(err, syscall.ENOSPC) || errors.As(err, &n) && (n == 112 || n == 39)
}

// detailOf 给前端文案补参数；只放用户看得懂的数字或相对路径，不把标题带给页面。
func detailOf(err error) string {
	if errors.Is(err, note.ErrTitleTooLong) {
		return strconv.Itoa(note.MaxTitleLen)
	}
	if errors.Is(err, tags.ErrTooLong) {
		return strconv.Itoa(tags.MaxLen)
	}
	var restoreErr *restoreFailedError
	if errors.As(err, &restoreErr) {
		return restoreErr.detail
	}
	var takenErr *nameTakenError
	if errors.As(err, &takenErr) {
		return takenErr.path
	}
	var detailErr *detailError
	if errors.As(err, &detailErr) {
		return detailErr.detail
	}
	return ""
}
