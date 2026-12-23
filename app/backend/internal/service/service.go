// Package service 是页面调用的绑定方法，只做编排。
package service

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"time"

	"tangzhi/internal/boot"
	"tangzhi/internal/logx"
	"tangzhi/internal/note"
	"tangzhi/internal/update"
	"tangzhi/internal/watch"
)

// testSync 是可注入的同步点，单测用它复现请求等待期间换根/外部改动，不靠固定等待。
var testSync func(step string)

func syncPoint(step string) {
	if testSync != nil {
		testSync(step)
	}
}

// readFileHook 测试可注入正文读取失败，或在读取后、返回前替换同路径文件。
// 默认路径仍固定打开同一句柄读取；测试替换后用 hook 返回值与读取后的路径/句柄核对。
var readFileHook = os.ReadFile

type rootToken struct {
	root string
	gen  uint64
	has  bool
}

type Service struct {
	appData string

	mu            sync.Mutex
	root          *string             // nil = 还没选，或者这次用不了
	rootGen       uint64              // 每次换根递增；等待写锁的旧请求据此判定过期
	paths         map[string][]string // id → 相对路径，List() 重建；重复 id 按路径各留一份
	seen          map[string]note.Note
	catalogMode   bool
	pendingRoots  []string // 尚未完成恢复的根，来自 boot 配置
	pendingKnown  bool     // pendingRoots 是可信列表（配置读失败时为 false）
	bootRecovered bool     // 启动恢复真正回滚过；BootState 第一次读取时消费

	// settingsMu 只保护用户级设置文件的读写，不参与 saveMu 的保存/换根/轮询排序。
	settingsMu sync.Mutex

	// updateMu 保护最近一次成功落位的安装包记录与同一时间只下载一个的约束；不参与库读写。
	// 下载等待网络时不持锁；唯一较长持锁是打开前复核并调用系统打开。
	updateMu          sync.Mutex
	updateDownloading bool
	lastUpdate        update.Result // 最近一次成功落位的安装包及完成证据；零值表示没有可打开记录

	// saveMu 让保存排队（单用户、一次只有一篇在存）；同一篇的两次保存不会交叉，
	// 后一次会读到前一次刚写的 mtime，被外部改动检查拦下。
	// 外部改动轮询也拿这把锁：扫描与写操作不交叉，自己的写才能按 mtime+size 可靠忽略。
	saveMu sync.Mutex
	now    func() time.Time // SaveBody 写进 frontmatter 的 updated；测试固定它才能断言线路 JSON

	watcher       *watch.Watcher
	watchInterval time.Duration
	watchStop     chan struct{}
	watchWG       sync.WaitGroup
	watchDown     bool             // 上一轮扫描失败：持续失败只记一次，别每秒刷日志
	emitChange    func(WatchEvent) // 测试替换成收集器；正常构建广播给页面
	emitMedia     func(MediaEvent) // 外部图片出现/替换/删除的轻量失效通知

	// mediaMu 只保护当前库的外部图片候选与基线；handlers 用短锁登记，读文件时不持有。
	mediaMu   sync.Mutex
	mediaRoot string
	mediaGen  uint64
	mediaSeen map[string]mediaSeenEntry
}

func New(appData string) *Service {
	return &Service{
		appData:       appData,
		now:           time.Now,
		seen:          map[string]note.Note{},
		watcher:       watch.New(),
		watchInterval: defaultWatchInterval,
		emitChange:    broadcastWatchEvent,
		emitMedia:     broadcastMediaEvent,
	}
}

// Start 要在窗口创建前调用；写成函数而不是方法，因为导出方法都会被 mygo 绑给页面。
func Start(s *Service) { s.start() }

func (s *Service) start() {
	logx.Open(filepath.Join(s.appData, "logs"))
	prep := boot.Prepare(s.appData)
	s.setRoot(prep.Root)
	s.mu.Lock()
	s.pendingRoots = append([]string(nil), prep.Pending...)
	s.pendingKnown = prep.PendingKnown
	s.bootRecovered = prep.RolledBack
	s.mu.Unlock()
	s.startWatch()
}

func (s *Service) setRoot(root string) uint64 {
	s.mu.Lock()
	// 索引跟着根一起换：换库后旧 id 不能在新库的同名路径上解析。
	s.root, s.paths = nil, nil
	s.catalogMode = false
	s.seen = map[string]note.Note{}
	s.rootGen++
	gen := s.rootGen
	if root != "" {
		s.root = &root
	}
	s.mediaMu.Lock()
	s.mediaRoot = root
	s.mediaGen = gen
	s.mediaSeen = map[string]mediaSeenEntry{}
	s.mediaMu.Unlock()
	s.mu.Unlock()
	// 基线跟着根换：旧库的文件删除、新库已有的文件都不能被当成外部改动。
	if s.watcher != nil {
		if err := s.watcher.Reset(root); err != nil && root != "" {
			logx.For(logx.Store).Warn("WatchScan", logx.SysCode(err))
		}
	}
	return gen
}

func (s *Service) setPending(roots []string) {
	s.mu.Lock()
	s.pendingRoots = append([]string(nil), roots...)
	s.pendingKnown = true
	s.mu.Unlock()
}

func (s *Service) captureRoot() rootToken {
	s.mu.Lock()
	defer s.mu.Unlock()
	tok := rootToken{gen: s.rootGen, has: s.root != nil}
	if s.root != nil {
		tok.root = *s.root
	}
	return tok
}

// currentRootForToken 在持有 saveMu 时核对请求发起时的库根仍是当前库根。
func (s *Service) currentRootForToken(tok rootToken) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	curHas := s.root != nil
	if curHas != tok.has || s.rootGen != tok.gen || (tok.has && *s.root != tok.root) {
		return "", errStaleRoot
	}
	if !tok.has {
		return "", errNoRoot
	}
	return tok.root, nil
}

// resolveNoteTarget 在持有 saveMu 时按请求证据解析目标：根代际必须仍是请求那一次，
// path 必须在该 id 的当前索引里。缺字段、过期或路径不属于该 id 都按目标失效拒绝。
func (s *Service) resolveNoteTarget(tok rootToken, gen uint64, id, path string) (string, string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.root == nil {
		return "", "", errNoRoot
	}
	if !tok.has || tok.root != *s.root || s.rootGen != tok.gen || gen == 0 || gen != tok.gen {
		return "", "", errStaleRoot
	}
	if id == "" || path == "" || !slices.Contains(s.paths[id], path) {
		return "", "", errNoteNotFound
	}
	return tok.root, path, nil
}

// 绑定方法集中在这里，和 §2.2 一一对应；每个请求的编排在它自己的文件里。

type BootState struct {
	Root         *string  `json:"root"`
	Gen          uint64   `json:"gen"`
	Recovered    bool     `json:"recovered,omitzero"` // 启动时真正回滚过；第一次读取消费
	Pending      []string `json:"pending,omitempty"`  // 尚未完成恢复的库根
	PendingKnown bool     `json:"pendingKnown"`       // Pending 是否来自可信配置
}

func (s *Service) BootState() Result {
	return wrap("BootState", func() (any, error) {
		s.mu.Lock()
		defer s.mu.Unlock()
		root := s.root
		recovered := s.bootRecovered
		s.bootRecovered = false
		return BootState{
			Root:         root,
			Gen:          s.rootGen,
			Recovered:    recovered,
			Pending:      append([]string(nil), s.pendingRoots...),
			PendingKnown: s.pendingKnown,
		}, nil
	})
}

// PickRoot 取消时返回 nil，不是失败。
func (s *Service) PickRoot(ctx context.Context) Result {
	return wrap("PickRoot", func() (any, error) { return s.pickRoot(ctx) })
}

// RetryPendingRoot 重试一个待恢复库根的恢复流程，不改变当前启用的库根。
func (s *Service) RetryPendingRoot(path string) Result {
	return wrap("RetryPendingRoot", func() (any, error) { return s.retryPendingRoot(path) })
}

// UnbindRoot 解除当前工作区绑定，不删除文件，也不丢待恢复列表。
func (s *Service) UnbindRoot() Result {
	return wrap("UnbindRoot", func() (any, error) { return s.unbindRoot() })
}

func (s *Service) List() Result {
	return wrap("List", func() (any, error) { return s.list() })
}

// GetSettings 读用户级设置，缺失或损坏时返回默认值。
func (s *Service) GetSettings() Result {
	return wrap("GetSettings", func() (any, error) { return s.getSettings() })
}

// UpdateSettings 校验主题与代码块偏好并写入用户级设置文件，返回更新后的设置。
func (s *Service) UpdateSettings(in SettingsInput) Result {
	return wrap("UpdateSettings", func() (any, error) { return s.updateSettings(in) })
}

// UpdateMeta 改元数据：改标题、换封面走事务，只改标签是单文件原子写。
func (s *Service) UpdateMeta(in MetaInput) Result {
	return wrap("UpdateMeta", func() (any, error) { return s.updateMeta(in) })
}

// SaveBody 是单文件原子写，不进事务：失败时原文件保持原样。
func (s *Service) SaveBody(in SaveInput) Result {
	return wrap("SaveBody", func() (any, error) { return s.saveBody(in) })
}

// Create 带封面时写封面 + 写 md 一次事务；没有封面仍是单文件原子写。
func (s *Service) Create(in MetaInput) Result {
	return wrap("Create", func() (any, error) { return s.create(in) })
}

// Duplicate 复制正文、标签与独立的封面副本，写到源笔记所在的目录。
func (s *Service) Duplicate(in NoteRefInput) Result {
	return wrap("Duplicate", func() (any, error) { return s.duplicate(in) })
}

// Delete 走系统回收站；md 与自己的封面各走一次，失败时按设计回滚。
func (s *Service) Delete(in NoteRefInput) Result {
	return wrap("Delete", func() (any, error) { return s.del(in) })
}

// SaveImage 立刻把正文插图落盘，返回相对路径；插图不进事务。
func (s *Service) SaveImage(in ImageInput) Result {
	return wrap("SaveImage", func() (any, error) { return s.saveImage(in) })
}

// OpenNoteMenu 在右键处弹笔记的原生菜单，返回 edit / duplicate / delete，空串表示没选。
func (s *Service) OpenNoteMenu(ctx context.Context, in NoteMenuInput) Result {
	return wrap("OpenNoteMenu", func() (any, error) { return s.openNoteMenu(ctx, in) })
}

// OpenExternal 只用系统浏览器打开 https://github.com/ 下的链接。
func (s *Service) OpenExternal(url string) Result {
	return wrap("OpenExternal", func() (any, error) { return s.openExternalLink(url) })
}

// PlatformInfo 检测当前 Windows 版本与架构，用来在关于页显示并匹配安装包。
func (s *Service) PlatformInfo() Result {
	return wrap("PlatformInfo", func() (any, error) { return s.platformInfo() })
}

// DownloadUpdate 先核对官方发布信息，再试镜像、回退直链下载安装包，过程中通过 update:progress 报告进度；
// 主动取消返回无数据的成功结果。
func (s *Service) DownloadUpdate(ctx context.Context, in UpdateDownloadInput) Result {
	return wrap("DownloadUpdate", func() (any, error) { return s.downloadUpdate(ctx, in) })
}

// OpenUpdateInstaller 打开最近一次下载成功的安装包；不接收前端传路径，避免打开任意文件。
func (s *Service) OpenUpdateInstaller() Result {
	return wrap("OpenUpdateInstaller", func() (any, error) { return s.openUpdateInstaller() })
}
