package library

// AppDir 是应用在库根里唯一创建的目录；封面、插图、事务暂存与账本都收在它下面。
const AppDir = ".bonbon-notes"

// 新布局的相对路径；与旧目录一样都在库根下，rename 才不会跨卷。
const (
	CoversDir  = AppDir + "/covers"
	MediaDir   = AppDir + "/media"
	StagedDir  = AppDir + "/staged"
	JournalDir = AppDir + "/journal"
)

// 0.1.0 的旧布局目录：只保留读取、恢复与清理兼容，新写入不再使用。
const (
	LegacyCoversDir  = "covers"
	LegacyMediaDir   = "media"
	LegacyStagedDir  = ".staged"
	LegacyJournalDir = ".journal"
)
