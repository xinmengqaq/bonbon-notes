package service

import (
	"context"
	"encoding/json/jsontext"
	json "encoding/json/v2"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"

	"github.com/egoist/mygo"

	"tangzhi/internal/atomic"
	"tangzhi/internal/boot"
	"tangzhi/internal/errs"
	"tangzhi/internal/library"
	"tangzhi/internal/logx"
	"tangzhi/internal/media"
	"tangzhi/internal/txn"
)

func TestWrap(t *testing.T) {
	secret := `D:\笔记\我的秘密标题.md`
	for _, c := range []struct {
		name string
		op   string
		fn   func() (any, error)
		want Result
	}{
		{"success", "PickRoot", func() (any, error) { return "data", nil }, Result{OK: true, Data: "data"}},
		{"domain failure", "PickRoot", func() (any, error) { return nil, boot.ErrNotWritable }, Result{Code: 4003, Op: "PickRoot"}},
		// 报错原文带着路径和文件名；wrap 给前端的只有码。
		{"write failure", "SaveBody", func() (any, error) {
			return nil, &atomic.Error{Path: secret, Err: syscall.Errno(32)}
		}, Result{Code: 2002, Op: "SaveBody"}},
		{"unknown failure", "SaveBody", func() (any, error) { return nil, errors.New(secret + ": boom") }, Result{Code: 9000, Op: "SaveBody"}},
	} {
		if got := wrap(c.op, c.fn); got != c.want {
			t.Errorf("%s: %+v, want %+v", c.name, got, c.want)
		}
	}
}

// 编码必须和 mygo 的桥用同一套：JSON v2 加 EscapeForJS（见 mygo 的 ipc.go）。
// v1 和 v2 对「有类型的 nil 指针 + omitempty」的处理不一样，用 v1 测通过不代表线上是这样。
var wire = jsontext.EscapeForJS(true)

func TestResultShapesOnTheWire(t *testing.T) {
	root := `D:\笔记`
	for _, c := range []struct {
		name string
		in   Result
		want string
	}{
		{"cancelled pick", ok(nil), `{"ok":true}`},
		{"picked root", ok(Root{Path: root, Gen: 7}), `{"ok":true,"data":{"path":"D:\\笔记","gen":7}}`},
		{"no root yet", ok(BootState{}), `{"ok":true,"data":{"root":null,"gen":0,"pendingKnown":false}}`},
		{"with root", ok(BootState{Root: &root, Gen: 5}), `{"ok":true,"data":{"root":"D:\\笔记","gen":5,"pendingKnown":false}}`},
		{"failure", fail(errs.RootNotWritable, "PickRoot", ""), `{"ok":false,"code":4003,"op":"PickRoot"}`},
		{"empty list", ok([]string{}), `{"ok":true,"data":[]}`},
	} {
		b, err := json.Marshal(c.in, wire)
		if err != nil {
			t.Fatal(err)
		}
		if string(b) != c.want {
			t.Errorf("%s: %s, want %s", c.name, b, c.want)
		}
	}
}

func TestCodeOf(t *testing.T) {
	wrapped := func(err error) error { return errors.Join(errors.New("outer"), err) }
	for _, c := range []struct {
		err  error
		want errs.Code
	}{
		{boot.ErrNotWritable, errs.RootNotWritable},
		{wrapped(boot.ErrNotWritable), errs.RootNotWritable},
		{txn.ErrRolledBack, errs.TxnFailed},
		{txn.ErrRollbackFailed, errs.RollbackFailed},
		{errDialog, errs.DialogFailed},
		{library.ErrUnavailable, errs.ReadFailed},
		{media.ErrUnsupported, errs.ImageUnsupported},
		{wrapped(media.ErrUnsupported), errs.ImageUnsupported},
		{media.ErrDecode, errs.ImageDecodeFailed},
		{errBadImageData, errs.ImageDecodeFailed},
		{errRestoreFailed, errs.RollbackFailed},
		{wrapped(errRestoreFailed), errs.RollbackFailed},
		{errTrashFailed, errs.PlatformFailed},
		{wrapped(errTrashFailed), errs.PlatformFailed},
		{fs.ErrPermission, errs.StoreNotWritable},
		{&fs.PathError{Op: "write", Path: "x", Err: syscall.Errno(112)}, errs.DiskFull}, // Windows 磁盘满
		{&fs.PathError{Op: "write", Path: "x", Err: syscall.ENOSPC}, errs.DiskFull},
		{&atomic.Error{Path: "x", Err: errors.New("io")}, errs.WriteFailed},
		{&os.LinkError{Op: "rename", Old: "a", New: "b", Err: errors.New("io")}, errs.WriteFailed},
		{errors.New("C:\\Users\\someone\\秘密.md: boom"), errs.CodeGeneric},
	} {
		if got := codeOf(c.err); got != c.want {
			t.Errorf("codeOf(%v) = %d, want %d", c.err, got, c.want)
		}
	}
}

func TestStartWithoutRootReportsNoRoot(t *testing.T) {
	appData := t.TempDir()
	// Start 把日志落在这个临时目录里；收尾时先关掉它，否则 Windows 上目录删不掉。
	t.Cleanup(func() { logx.Flush(time.Second) })

	s := New(appData)
	Start(s)
	t.Cleanup(func() { Stop(s) })

	res := s.BootState()
	state, isState := res.Data.(BootState)
	if !res.OK || !isState || state.Root != nil || state.Gen == 0 {
		t.Fatalf("BootState() = %+v, want ok with root null and current gen", res)
	}
	if _, err := os.Stat(filepath.Join(s.appData, "config.json")); !errors.Is(err, fs.ErrNotExist) {
		t.Errorf("starting must not write a config before a root is picked: %v", err)
	}
	list := s.List()
	if data, ok := list.Data.(ListData); !list.OK || !ok || data.Gen != state.Gen || len(data.Notes) != 0 {
		t.Errorf("List() without root = %+v, want empty notes at gen %d", list, state.Gen)
	}
}

func TestBridgePassesTheResultThrough(t *testing.T) {
	want := fail(errs.RootNotWritable, "PickRoot", "")
	got, err := Bridge(context.Background(), mygo.CallInfo{Method: "Service.PickRoot"},
		func(context.Context) (any, error) { return want, nil })
	if err != nil || got != want {
		t.Fatalf("Bridge() = %v, %v, want the result untouched", got, err)
	}
}
