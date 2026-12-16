package logx

import (
	"fmt"
	"io"
	"os"
	"sync"
	"sync/atomic"
	"time"
)

// ring 满了丢最旧的，日志写入绝不阻塞调用方。
const (
	ringSize  = 512
	batchSize = 200
	tickEvery = time.Second
)

// state 实现 zapcore.WriteSyncer，zap 的 core 可以直接用。
type state struct {
	mu     sync.Mutex
	ring   [ringSize][]byte
	head   int
	n      int
	out    func([][]byte) error
	closer io.Closer

	wake     chan struct{}
	exited   chan struct{}
	stopping atomic.Bool
}

func newState(out func([][]byte) error) *state {
	return &state{out: out, wake: make(chan struct{}, 1), exited: make(chan struct{})}
}

// Write 先把 p 拷一份：zap 会回收传入的切片。
func (s *state) Write(p []byte) (int, error) {
	line := append([]byte(nil), p...)
	s.mu.Lock()
	if s.n == ringSize {
		s.ring[s.head] = nil
		s.head = (s.head + 1) % ringSize
	} else {
		s.n++
	}
	s.ring[(s.head+s.n-1)%ringSize] = line
	full := s.n >= batchSize
	s.mu.Unlock()
	if full {
		select {
		case s.wake <- struct{}{}:
		default:
		}
	}
	return len(p), nil
}

func (s *state) Sync() error {
	s.drain()
	return nil
}

func (s *state) take() [][]byte {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.n == 0 {
		return nil
	}
	lines := make([][]byte, s.n)
	for i := range lines {
		at := (s.head + i) % ringSize
		lines[i] = s.ring[at]
		s.ring[at] = nil
	}
	s.head, s.n = 0, 0
	return lines
}

func (s *state) use(out func([][]byte) error, closer io.Closer) {
	s.mu.Lock()
	s.out, s.closer = out, closer
	s.mu.Unlock()
}

func (s *state) loop() {
	t := time.NewTicker(tickEvery)
	defer t.Stop()
	for {
		select {
		case <-s.wake:
		case <-t.C:
		}
		s.drain()
		if s.stopping.Load() {
			break
		}
	}
	close(s.exited)
}

// drain 写不进去只能丢掉这一批：日志不能让调用方失败。
func (s *state) drain() {
	lines := s.take()
	s.mu.Lock()
	out := s.out
	s.mu.Unlock()
	if len(lines) == 0 {
		return
	}
	if err := out(lines); err != nil {
		fmt.Fprintf(os.Stderr, "logx: dropped %d lines: %v\n", len(lines), err)
	}
}

// stop 等缓冲写完，最多等 timeout：退出不能被日志拖住。
func (s *state) stop(timeout time.Duration) {
	s.stopping.Store(true)
	select {
	case s.wake <- struct{}{}:
	default:
	}
	select {
	case <-s.exited:
	case <-time.After(timeout):
		return
	}
	s.mu.Lock()
	closer := s.closer
	s.closer = nil
	s.mu.Unlock()
	if closer != nil {
		closer.Close()
	}
}

func toStderr(lines [][]byte) error {
	for _, l := range lines {
		os.Stderr.Write(l)
	}
	return nil
}
