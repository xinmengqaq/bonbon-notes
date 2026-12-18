package service

import (
	"context"
	"errors"
	"fmt"

	"github.com/egoist/mygo"

	"tangzhi/internal/boot"
)

type Root struct {
	Path      string `json:"path"`
	Gen       uint64 `json:"gen"`
	Recovered bool   `json:"recovered,omitzero"` // 这次启用真正回滚过事务；成功返回里的轻提示信号
}

// errDialog 只表示对话框本身失败；用户取消不是错误。
var errDialog = errors.New("service: a system dialog failed")

// pickDirectory 测试可替换它，在不弹系统选夹框的情况下验证取消、失败与成功路径。
var pickDirectory = mygo.Dialog.Open

func (s *Service) pickRoot(ctx context.Context) (any, error) {
	paths, err := pickDirectory(mygo.OpenDialogOptions{
		Parent:      mygo.CallerWindow(ctx),
		Title:       "选择存放笔记的文件夹",
		ButtonLabel: "就用这个文件夹",
		Directory:   true,
	})
	if err != nil {
		return nil, fmt.Errorf("%w: %w", errDialog, err)
	}
	if len(paths) == 0 {
		// 返回 nil, nil：成功但没有 data。别写 (*Root)(nil)，桥的 JSON v2 一样会省掉它。
		return nil, nil
	}
	// 换库根和保存、轮询排同一把队：不能一边换根一边往旧根写或收旧根的事件。
	s.saveMu.Lock()
	defer s.saveMu.Unlock()
	out, err := boot.Use(s.appData, paths[0])
	if !out.PendingUnknown {
		s.setPending(out.Pending)
	}
	if err != nil {
		// 选库失败不动当前库根、索引、自写记录与监听状态。
		return nil, err
	}
	gen := s.setRoot(paths[0])
	return Root{Path: paths[0], Gen: gen, Recovered: out.Recovery.RolledBack()}, nil
}

// unbindRoot 只解除当前工作区绑定：配置落盘成功后才清当前根、索引与监听基线。
func (s *Service) unbindRoot() (any, error) {
	s.saveMu.Lock()
	defer s.saveMu.Unlock()
	out, err := boot.Unbind(s.appData)
	if !out.PendingUnknown {
		s.setPending(out.Pending)
	}
	if err != nil {
		return nil, err
	}
	s.setRoot("")
	return nil, nil
}

func (s *Service) retryPendingRoot(path string) (any, error) {
	s.saveMu.Lock()
	defer s.saveMu.Unlock()
	out, err := boot.Retry(s.appData, path)
	if !out.PendingUnknown {
		s.setPending(out.Pending)
	}
	if err != nil {
		return nil, err
	}
	return nil, nil
}
