package boot

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"slices"

	"go.uber.org/zap"

	"tangzhi/internal/atomic"
	"tangzhi/internal/library"
	"tangzhi/internal/logx"
	"tangzhi/internal/txn"
)

var ErrNotWritable = errors.New("boot: the folder cannot be written to")

// ErrNotPending 表示想重试的根不在待恢复记录里。
var ErrNotPending = errors.New("boot: the root is not waiting for recovery")

// ErrSaveConfig 表示配置写入失败；与恢复失败一起返回时可用 errors.Is 分别辨别。
var ErrSaveConfig = errors.New("boot: cannot save the config")

// 测试可注入探测文件名与写步骤，验证独占创建、写失败与清理结果。
var (
	probeName = func() string {
		var b [8]byte
		if _, err := rand.Read(b[:]); err != nil {
			return "write-probe"
		}
		return "write-probe-" + hex.EncodeToString(b[:])
	}
	probeWrite = func(f *os.File) error {
		_, err := f.Write([]byte("糖纸写入检查"))
		return err
	}
	probeClose  = func(f *os.File) error { return f.Close() }
	removeProbe = os.Remove
)

// open 在库根不在时不重建空壳：那会让用户以为笔记丢了。
func open(root string) error {
	info, err := os.Stat(root)
	if err != nil {
		return err
	}
	if !info.IsDir() {
		return errors.New("boot: the library root is not a folder")
	}
	// 只建 .bonbon-notes 与事务目录；covers/media 在第一次写入时按需创建。
	for _, d := range []string{library.AppDir, library.StagedDir, library.JournalDir} {
		full := filepath.Join(root, filepath.FromSlash(d))
		if info, err := os.Stat(full); err == nil {
			if info.IsDir() {
				continue
			}
			// journal 位置被文件占住时交给 Recover 报 ErrRollbackFailed，
			// 不能被前置建目录失败伪装成“不可写”。
			if d == library.JournalDir {
				continue
			}
			return fmt.Errorf("%s is not a directory", d)
		} else if !errors.Is(err, fs.ErrNotExist) {
			return err
		}
		if err := os.MkdirAll(full, 0o755); err != nil {
			return err
		}
	}
	return nil
}

// checkWritable 真写一个独占创建的探测文件：不覆盖同名用户文件，并检查写入、关闭与清理结果。
func checkWritable(root string) error {
	dir := filepath.Join(root, txn.StagedDir)
	var last error
	for range 8 {
		path := filepath.Join(dir, probeName())
		f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o666)
		if errors.Is(err, fs.ErrExist) {
			last = err
			continue
		}
		if err != nil {
			return err
		}
		werr := probeWrite(f)
		if werr == nil {
			werr = f.Sync()
		}
		if cerr := probeClose(f); werr == nil {
			werr = cerr
		}
		rerr := removeProbe(path)
		if werr == nil {
			werr = rerr
		}
		return werr
	}
	return last
}

// enable 是两个入口共用的库准备流程：检查根、真写探测、恢复、安全清理。
// 恢复结果在这里统一记日志；恢复失败保留 txn.ErrRollbackFailed，不与不可写混成一类。
func enable(root string) (txn.Recovery, error) {
	var rec txn.Recovery
	if err := open(root); err != nil {
		return rec, fmt.Errorf("%w: %w", ErrNotWritable, err)
	}
	if err := checkWritable(root); err != nil {
		return rec, fmt.Errorf("%w: %w", ErrNotWritable, err)
	}
	// 先恢复 0.1.0 的旧事务目录，再处理新布局；旧材料失败时不能启用来清理它。
	legacy, err := txn.RecoverLegacy(root)
	if err != nil {
		logRecovery(legacy, err)
		return legacy, err
	}
	current, err := txn.Recover(root)
	rec = legacy
	rec.Actions = append(rec.Actions, current.Actions...)
	rec.CleanedStaged += current.CleanedStaged
	logRecovery(rec, err)
	if err != nil {
		return rec, err
	}
	removeEmptyLegacyTxnDirs(root)
	sweep(root)
	return rec, nil
}

// removeEmptyLegacyTxnDirs 在旧事务收尾后清掉空的旧内部目录；非空或删不掉就留着。
func removeEmptyLegacyTxnDirs(root string) {
	for _, d := range []string{library.LegacyStagedDir, library.LegacyJournalDir} {
		os.Remove(filepath.Join(root, filepath.FromSlash(d)))
	}
}

// recoveryLogger 测试可替换成 observer，验证等级、scope、op 与字段。
var recoveryLogger = func() *zap.Logger { return logx.For(logx.Boot) }

// logRecovery 是两条入口共用的恢复日志：每个实际动作一条 WARN，失败另记 ERROR；不记路径与原文。
func logRecovery(rec txn.Recovery, err error) {
	log := recoveryLogger()
	for _, action := range rec.Actions {
		log.Warn("RecoverTxn", zap.String("id", action.ID))
	}
	if rec.CleanedStaged > 0 {
		log.Warn("RecoverTxn")
	}
	if err != nil {
		log.Error("RecoverTxn", logx.SysCode(err))
	}
}

// Outcome 是选库/重试返回的恢复信号与最新待恢复列表。
// PendingUnknown 为真表示配置没读出来、Pending 不可信，调用方应保留当前内存里的待恢复列表。
type Outcome struct {
	Recovery       txn.Recovery
	Pending        []string
	PendingUnknown bool
}

// Use 启用用户选中的库根；成功后才持久化新根，恢复失败把根记入待恢复列表且不动原 Root。
func Use(appData, dir string) (Outcome, error) {
	cfg, err := loadForChange(appData)
	if err != nil {
		// 配置读不了时既不能确认待恢复入口，也不能安全覆盖配置：保留旧文件与磁盘状态。
		return Outcome{PendingUnknown: true}, fmt.Errorf("boot: load config: %w", err)
	}
	rec, enableErr := enable(dir)
	if enableErr != nil {
		if errors.Is(enableErr, txn.ErrRollbackFailed) {
			before := cfg
			cfg = addPending(cfg, dir)
			if serr := save(appData, cfg); serr != nil {
				// 新 pending 没写进配置，不能拿它覆盖已持久化的可信列表。
				return Outcome{Recovery: rec, Pending: before.Pending}, errors.Join(enableErr, fmt.Errorf("%w: save config: %w", ErrSaveConfig, serr))
			}
		}
		return Outcome{Recovery: rec, Pending: cfg.Pending}, enableErr
	}
	before := cfg
	cfg = removePending(cfg, dir)
	cfg.Root = dir
	if serr := save(appData, cfg); serr != nil {
		return Outcome{Recovery: rec, Pending: before.Pending}, fmt.Errorf("%w: save config: %w", ErrSaveConfig, serr)
	}
	return Outcome{Recovery: rec, Pending: cfg.Pending}, nil
}

// Retry 只重试一个待恢复根的恢复流程，成功后从待恢复列表移除，不改当前启用的 Root。
func Retry(appData, dir string) (Outcome, error) {
	cfg, err := Load(appData)
	if err != nil {
		return Outcome{PendingUnknown: true}, err
	}
	if !slices.Contains(cfg.Pending, dir) {
		return Outcome{Pending: cfg.Pending}, ErrNotPending
	}
	rec, enableErr := enable(dir)
	if enableErr != nil {
		if errors.Is(enableErr, txn.ErrRollbackFailed) {
			before := cfg
			cfg = addPending(cfg, dir)
			if serr := save(appData, cfg); serr != nil {
				return Outcome{Recovery: rec, Pending: before.Pending}, errors.Join(enableErr, fmt.Errorf("%w: save config: %w", ErrSaveConfig, serr))
			}
		}
		return Outcome{Recovery: rec, Pending: cfg.Pending}, enableErr
	}
	before := cfg
	cfg = removePending(cfg, dir)
	if serr := save(appData, cfg); serr != nil {
		return Outcome{Recovery: rec, Pending: before.Pending}, fmt.Errorf("%w: save config: %w", ErrSaveConfig, serr)
	}
	return Outcome{Recovery: rec, Pending: cfg.Pending}, nil
}

// Unbind 只解除当前工作区绑定：清空 Root、保留 Pending，不删除库里的任何文件。
// 配置读不了或损坏时拒绝动手并保留原配置材料；保存失败时旧 Root/Pending 完好。
func Unbind(appData string) (Outcome, error) {
	cfg, exists, err := readForUnbind(appData)
	if err != nil {
		return Outcome{PendingUnknown: true}, fmt.Errorf("boot: load config: %w", err)
	}
	if !exists {
		return Outcome{}, nil
	}
	before := cfg
	cfg.Root = ""
	if serr := save(appData, cfg); serr != nil {
		return Outcome{Pending: before.Pending}, fmt.Errorf("%w: save config: %w", ErrSaveConfig, serr)
	}
	return Outcome{Pending: cfg.Pending}, nil
}

// sweep 只扫应用目录与库根一层的临时文件；用户放在库根里的别的东西不碰。
func sweep(root string) {
	dirs := []string{
		filepath.Join(root, filepath.FromSlash(library.CoversDir)),
		filepath.Join(root, filepath.FromSlash(library.MediaDir)),
		filepath.Join(root, filepath.FromSlash(library.JournalDir)),
		// 旧布局里旧笔记/旧附件可能还在用，崩溃留下的临时文件也要清。
		filepath.Join(root, library.LegacyCoversDir),
		filepath.Join(root, library.LegacyMediaDir),
		filepath.Join(root, library.LegacyJournalDir),
		filepath.Join(root, "notes"),
	}
	atomic.Sweep(dirs...)
	// 新笔记落在库根，写入临时文件也在这一层；不递归扫整个用户文件夹。
	atomic.SweepFlat(root)
}
