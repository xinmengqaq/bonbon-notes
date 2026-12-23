package service

import (
	"context"
	"fmt"
	"os"
	"strings"

	"github.com/egoist/mygo"
	"tangzhi/internal/boot"
	"tangzhi/internal/library"
	"tangzhi/internal/projects"
)

func (s *Service) ListProjects() Result {
	return wrap("ListProjects", func() (any, error) {
		list, err := projects.Load(s.appData)
		if err != nil {
			return nil, err
		}
		return list.Projects, nil
	})
}

// 项目操作与换根串行，选夹框和系统文件管理器不占用写锁。
func (s *Service) editProjects(op string, edit func(*projects.List, rootToken) error) Result {
	return wrap(op, func() (any, error) {
		s.saveMu.Lock()
		defer s.saveMu.Unlock()
		list, err := projects.Load(s.appData)
		if err != nil {
			return nil, err
		}
		if err := edit(list, s.captureRoot()); err != nil {
			return nil, err
		}
		if err := list.Save(); err != nil {
			return nil, err
		}
		return list.Projects, nil
	})
}

func (s *Service) RememberProject(gen uint64) Result {
	return s.editProjects("RememberProject", func(list *projects.List, tok rootToken) error {
		if !tok.has || gen != tok.gen {
			return projects.ErrChanged
		}
		return list.Remember(tok.root)
	})
}

func (s *Service) RenameProject(previous projects.Entry, name string) Result {
	return s.editProjects("RenameProject", func(list *projects.List, _ rootToken) error {
		e, err := list.Match(previous)
		if err != nil {
			return err
		}
		name = strings.TrimSpace(name)
		if name == "" || strings.ContainsAny(name, "\r\n\x00") {
			return projects.ErrChanged
		}
		e.Name = name
		return nil
	})
}

func (s *Service) PinProject(previous projects.Entry) Result {
	return s.editProjects("PinProject", func(list *projects.List, _ rootToken) error {
		e, err := list.Match(previous)
		if err != nil {
			return err
		}
		e.Pinned = !e.Pinned
		return nil
	})
}

func (s *Service) RemoveProject(previous projects.Entry) Result {
	return s.editProjects("RemoveProject", func(list *projects.List, tok rootToken) error {
		e, err := list.Match(previous)
		if err != nil {
			return err
		}
		if projects.SamePath(e.Path, tok.root) {
			return projects.ErrChanged
		}
		list.Remove(e)
		return nil
	})
}

func (s *Service) RelocateProject(ctx context.Context, previous projects.Entry) Result {
	paths, err := pickDirectory(mygo.OpenDialogOptions{Parent: mygo.CallerWindow(ctx), Title: "重新选择项目位置", Directory: true})
	if err != nil {
		return wrap("RelocateProject", func() (any, error) { return nil, fmt.Errorf("%w: %w", errDialog, err) })
	}
	if len(paths) == 0 {
		return ok(nil)
	}
	return s.editProjects("RelocateProject", func(list *projects.List, tok rootToken) error {
		e, err := list.Match(previous)
		if err != nil {
			return err
		}
		if projects.SamePath(tok.root, e.Path) || projects.SamePath(tok.root, paths[0]) {
			return projects.ErrChanged
		}
		if err := projectDirectory(paths[0]); err != nil {
			return err
		}
		return list.Relocate(e, paths[0])
	})
}

func projectDirectory(path string) error {
	info, err := os.Stat(path)
	if err != nil {
		return fmt.Errorf("%w: %w", library.ErrUnavailable, err)
	}
	if !info.IsDir() {
		return library.ErrUnavailable
	}
	return nil
}

func (s *Service) ShowProject(previous projects.Entry) Result {
	return wrap("ShowProject", func() (any, error) {
		list, err := projects.Load(s.appData)
		if err != nil {
			return nil, err
		}
		e, err := list.Match(previous)
		if err != nil {
			return nil, err
		}
		if err := projectDirectory(e.Path); err != nil {
			return nil, err
		}
		if err := openInstaller(e.Path); err != nil {
			return nil, fmt.Errorf("%w: %w", errOpenFolder, err)
		}
		return nil, nil
	})
}

func (s *Service) OpenProject(previous projects.Entry, gen uint64) Result {
	return wrap("OpenProject", func() (any, error) {
		s.saveMu.Lock()
		defer s.saveMu.Unlock()
		tok := s.captureRoot()
		if tok.gen != gen || projects.SamePath(tok.root, previous.Path) {
			return nil, projects.ErrChanged
		}
		list, err := projects.Load(s.appData)
		if err != nil {
			return nil, err
		}
		e, err := list.Match(previous)
		if err != nil {
			return nil, err
		}
		out, err := boot.Use(s.appData, e.Path)
		if !out.PendingUnknown {
			s.setPending(out.Pending)
		}
		if err != nil {
			return nil, err
		}
		return Root{Path: e.Path, Gen: s.setRoot(e.Path), Recovered: out.Recovery.RolledBack()}, nil
	})
}
