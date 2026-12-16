// Package logx 是日志：一行一条 JSON，按天切片。
// 标题与正文不进日志，记错误只用 SysCode。
package logx

import (
	"errors"
	"sync"
	"syscall"
	"time"

	"go.uber.org/zap"
	"go.uber.org/zap/zapcore"
)

// Scope 是日志分类，只能用这三个常量。
type Scope string

const (
	Boot   Scope = "boot"
	Store  Scope = "store"
	Bridge Scope = "bridge"
)

const flushTimeout = 2 * time.Second

var (
	global *logger
	start  sync.Once
)

// Init 在 debug 为 false 时整个关掉 DEBUG；产物一律如此。
func Init(debug bool) {
	start.Do(func() { global = newLogger(debug) })
}

// For 给日志加 scope 字段。
func For(scope Scope) *zap.Logger {
	Init(false)
	return global.For(scope)
}

func Open(dir string) bool {
	Init(false)
	return global.open(dir)
}

func Flush(timeout time.Duration) {
	Init(false)
	global.state.stop(timeout)
}

// SysCode 是日志里记错误的唯一方式；zap.Error 会带报错原文。
func SysCode(err error) zap.Field {
	var n syscall.Errno
	if errors.As(err, &n) {
		return zap.Int("syscode", int(n))
	}
	return zap.Skip()
}

type logger struct {
	root  *zap.Logger
	state *state
}

func encoderConfig() zapcore.EncoderConfig {
	return zapcore.EncoderConfig{
		TimeKey:     "ts",
		LevelKey:    "level",
		MessageKey:  "op",
		EncodeTime:  zapcore.ISO8601TimeEncoder,
		EncodeLevel: zapcore.CapitalLevelEncoder,
	}
}

func newLogger(debug bool) *logger {
	s := newState(toStderr)
	min := zapcore.InfoLevel
	if debug {
		min = zapcore.DebugLevel
	}
	l := &logger{state: s, root: zap.New(
		zapcore.NewCore(zapcore.NewJSONEncoder(encoderConfig()), s, min),
		// Fatal 会直接退出进程，先把缓冲落盘。
		zap.WithFatalHook(fatalFlush{s}),
	)}
	go s.loop()
	return l
}

type fatalFlush struct{ s *state }

func (f fatalFlush) OnWrite(*zapcore.CheckedEntry, []zapcore.Field) { f.s.stop(flushTimeout) }

func (l *logger) For(scope Scope) *zap.Logger {
	return l.root.With(zap.String("scope", string(scope)))
}

func (l *logger) open(dir string) bool {
	f, err := openFiles(dir)
	if err != nil {
		l.For(Boot).Warn("OpenLogs", SysCode(err))
		return false
	}
	l.state.use(f.write, f)
	return true
}
