// Package boot 定下启动时的事：配置、库根、目录布局、上次事务的收尾。
package boot

import (
	"errors"
	"slices"

	"go.uber.org/zap"

	"tangzhi/internal/logx"
	"tangzhi/internal/txn"
)

// Prepared 是启动时读配置并尝试启用既有库根后的结果。
// PendingKnown 为假表示配置没读出来，Pending 不能当作可信空列表。
type Prepared struct {
	Root         string
	Recovery     txn.Recovery
	RolledBack   bool
	Pending      []string
	PendingKnown bool
}

// Prepare 不返回错误：配置坏了先安全备份再当没选过，库根用不了等用户重选，启动照常。
// 已配置的根恢复失败时记入 Pending，不自动重建，也不让故障根抢占其他库。
func Prepare(appData string) Prepared {
	log := logx.For(logx.Boot)

	cfg, err := Load(appData)
	pendingKnown := true
	switch {
	case errors.Is(err, ErrCorrupted):
		log.Warn("ConfigCorrupted")
	case err != nil:
		pendingKnown = false
		log.Error("LoadConfig", logx.SysCode(err))
	}

	if root := cfg.Root; root != "" {
		rec, enableErr := enable(root)
		if enableErr == nil {
			if slices.Contains(cfg.Pending, root) {
				before := cfg
				cfg = removePending(cfg, root)
				if serr := save(appData, cfg); serr != nil {
					// 待办还没从磁盘移除，就不能先从内存列表消掉。
					cfg = before
					log.Error("SaveConfig", logx.SysCode(serr))
				}
			}
			log.Info("Ready", zap.Bool("root", true))
			return Prepared{Root: root, Recovery: rec, RolledBack: rec.RolledBack(), Pending: cfg.Pending, PendingKnown: pendingKnown}
		}
		if errors.Is(enableErr, txn.ErrRollbackFailed) {
			before := cfg
			cfg = addPending(cfg, root)
			if serr := save(appData, cfg); serr != nil {
				// 新故障根没写进磁盘：不发布未持久化的待办，保留原配置与原列表。
				cfg = before
				log.Error("SaveConfig", logx.SysCode(serr))
			}
		} else {
			log.Warn("RootUnavailable", logx.SysCode(enableErr))
		}
	}
	log.Info("Ready", zap.Bool("root", false))
	return Prepared{Pending: cfg.Pending, PendingKnown: pendingKnown}
}
