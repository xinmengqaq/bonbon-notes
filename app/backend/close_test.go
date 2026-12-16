package main

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/egoist/mygo"
)

func waitClosingDone(t *testing.T, c *closer) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for c.closing.Load() {
		if time.Now().After(deadline) {
			t.Fatal("handshake did not finish")
		}
		time.Sleep(time.Millisecond)
	}
}

func TestCloseFlushesThenDestroys(t *testing.T) {
	var flushes, asks, destroys atomic.Int32
	c := &closer{
		timeout: closeTimeout,
		flush: func(context.Context) (bool, error) {
			flushes.Add(1)
			return true, nil
		},
		ask: func(context.Context) (string, error) {
			asks.Add(1)
			return closeAnswerCancel, nil
		},
		destroy: func() { destroys.Add(1) },
	}

	c.handleClose(&mygo.CloseEvent{})
	waitClosingDone(t, c)

	if got := flushes.Load(); got != 1 {
		t.Fatalf("flush calls = %d, want 1", got)
	}
	if got := asks.Load(); got != 0 {
		t.Fatalf("ask calls = %d, want 0", got)
	}
	if got := destroys.Load(); got != 1 {
		t.Fatalf("destroy calls = %d, want 1", got)
	}
}

func TestCloseCancelKeepsWindowAndResets(t *testing.T) {
	var flushes, asks, destroys atomic.Int32
	c := &closer{
		timeout: closeTimeout,
		flush: func(context.Context) (bool, error) {
			flushes.Add(1)
			return false, nil
		},
		ask: func(context.Context) (string, error) {
			asks.Add(1)
			return closeAnswerCancel, nil
		},
		destroy: func() { destroys.Add(1) },
	}

	first := &mygo.CloseEvent{}
	c.handleClose(first)
	waitClosingDone(t, c)

	if !first.DefaultPrevented() {
		t.Fatal("first close was not prevented")
	}
	if got := destroys.Load(); got != 0 {
		t.Fatalf("destroy calls = %d after cancel, want 0", got)
	}
	if got := flushes.Load(); got != 1 {
		t.Fatalf("flush calls = %d, want 1", got)
	}
	if got := asks.Load(); got != 1 {
		t.Fatalf("ask calls = %d, want 1", got)
	}

	// 取消必须复位，下一次关窗要重新握手。
	c.handleClose(&mygo.CloseEvent{})
	waitClosingDone(t, c)
	if got := flushes.Load(); got != 2 {
		t.Fatalf("flush calls after second close = %d, want 2", got)
	}
}

func TestCloseRetryThenSuccess(t *testing.T) {
	var flushes, asks, destroys atomic.Int32
	c := &closer{
		timeout: closeTimeout,
		flush: func(context.Context) (bool, error) {
			return flushes.Add(1) > 1, nil
		},
		ask: func(context.Context) (string, error) {
			asks.Add(1)
			return closeAnswerRetry, nil
		},
		destroy: func() { destroys.Add(1) },
	}

	c.handshake()

	if got := flushes.Load(); got != 2 {
		t.Fatalf("flush calls = %d, want 2", got)
	}
	if got := asks.Load(); got != 1 {
		t.Fatalf("ask calls = %d, want 1", got)
	}
	if got := destroys.Load(); got != 1 {
		t.Fatalf("destroy calls = %d, want 1", got)
	}
}

func TestCloseRetryFailureAsksAgain(t *testing.T) {
	var flushes, asks, destroys atomic.Int32
	answers := []string{closeAnswerRetry, closeAnswerCancel}
	c := &closer{
		timeout: closeTimeout,
		flush: func(context.Context) (bool, error) {
			flushes.Add(1)
			return false, nil
		},
		ask: func(context.Context) (string, error) {
			n := int(asks.Add(1))
			return answers[n-1], nil
		},
		destroy: func() { destroys.Add(1) },
	}

	c.handshake()

	if got := flushes.Load(); got != 2 {
		t.Fatalf("flush calls = %d, want 2", got)
	}
	if got := asks.Load(); got != 2 {
		t.Fatalf("ask calls = %d, want 2", got)
	}
	if got := destroys.Load(); got != 0 {
		t.Fatalf("destroy calls = %d after second cancel, want 0", got)
	}
}

func TestCloseAnswerCloseDestroys(t *testing.T) {
	var flushes, asks, destroys atomic.Int32
	c := &closer{
		timeout: closeTimeout,
		flush: func(context.Context) (bool, error) {
			flushes.Add(1)
			return false, nil
		},
		ask: func(context.Context) (string, error) {
			asks.Add(1)
			return closeAnswerClose, nil
		},
		destroy: func() { destroys.Add(1) },
	}

	c.handshake()

	if got := flushes.Load(); got != 1 {
		t.Fatalf("flush calls = %d, want 1", got)
	}
	if got := asks.Load(); got != 1 {
		t.Fatalf("ask calls = %d, want 1", got)
	}
	if got := destroys.Load(); got != 1 {
		t.Fatalf("destroy calls = %d, want 1", got)
	}
}

func TestCloseUnknownAnswerKeepsWindow(t *testing.T) {
	var asks, destroys atomic.Int32
	c := &closer{
		timeout: closeTimeout,
		flush: func(context.Context) (bool, error) {
			return false, nil
		},
		ask: func(context.Context) (string, error) {
			asks.Add(1)
			return "later", nil
		},
		destroy: func() { destroys.Add(1) },
	}

	c.handshake()

	if got := asks.Load(); got != 1 {
		t.Fatalf("ask calls = %d, want 1", got)
	}
	if got := destroys.Load(); got != 0 {
		t.Fatalf("destroy calls = %d for an unknown answer, want 0", got)
	}
}

func TestCloseTimeoutAsksUser(t *testing.T) {
	var asks, destroys atomic.Int32
	c := &closer{
		timeout: 20 * time.Millisecond,
		flush: func(ctx context.Context) (bool, error) {
			<-ctx.Done()
			return false, ctx.Err()
		},
		ask: func(context.Context) (string, error) {
			asks.Add(1)
			return closeAnswerCancel, nil
		},
		destroy: func() { destroys.Add(1) },
	}

	start := time.Now()
	c.handshake()
	elapsed := time.Since(start)

	if elapsed < 10*time.Millisecond {
		t.Fatalf("handshake returned after %v without waiting for the timeout", elapsed)
	}
	if got := asks.Load(); got != 1 {
		t.Fatalf("ask calls = %d, want 1", got)
	}
	if got := destroys.Load(); got != 0 {
		t.Fatalf("destroy calls = %d after timeout, want 0", got)
	}
}

func TestCloseWithoutPageAsksUser(t *testing.T) {
	if ok, err := pageFlush(nil, context.Background()); ok || err == nil {
		t.Fatalf("pageFlush(nil) = %v, %v; want false and an error", ok, err)
	}
	if answer, err := pageAsk(nil, context.Background()); answer != "" || err == nil {
		t.Fatalf("pageAsk(nil) = %q, %v; want an empty answer and an error", answer, err)
	}

	var asks, destroys atomic.Int32
	c := &closer{
		timeout: closeTimeout,
		flush: func(ctx context.Context) (bool, error) {
			return pageFlush(nil, ctx)
		},
		ask: func(ctx context.Context) (string, error) {
			asks.Add(1)
			return pageAsk(nil, ctx)
		},
		destroy: func() { destroys.Add(1) },
	}

	c.handshake()

	if got := asks.Load(); got != 1 {
		t.Fatalf("ask calls = %d, want 1", got)
	}
	if got := destroys.Load(); got != 0 {
		t.Fatalf("destroy calls = %d without a page, want 0", got)
	}
}

func TestCloseAskErrorKeepsWindow(t *testing.T) {
	var flushes, asks, destroys atomic.Int32
	c := &closer{
		timeout: closeTimeout,
		flush: func(context.Context) (bool, error) {
			flushes.Add(1)
			return false, nil
		},
		ask: func(context.Context) (string, error) {
			asks.Add(1)
			return "", errors.New("ask failed")
		},
		destroy: func() { destroys.Add(1) },
	}

	c.handshake()

	if got := flushes.Load(); got != 1 {
		t.Fatalf("flush calls = %d, want 1", got)
	}
	if got := asks.Load(); got != 1 {
		t.Fatalf("ask calls = %d, want 1", got)
	}
	if got := destroys.Load(); got != 0 {
		t.Fatalf("destroy calls = %d after ask error, want 0", got)
	}
}

func TestCloseNonStringAnswerKeepsWindow(t *testing.T) {
	if answer, err := closeAnswer(42); answer != "" || err == nil {
		t.Fatalf("closeAnswer(42) = %q, %v; want an empty answer and an error", answer, err)
	}

	var asks, destroys atomic.Int32
	c := &closer{
		timeout: closeTimeout,
		flush: func(context.Context) (bool, error) {
			return false, nil
		},
		ask: func(context.Context) (string, error) {
			asks.Add(1)
			return closeAnswer(42)
		},
		destroy: func() { destroys.Add(1) },
	}

	c.handshake()

	if got := asks.Load(); got != 1 {
		t.Fatalf("ask calls = %d, want 1", got)
	}
	if got := destroys.Load(); got != 0 {
		t.Fatalf("destroy calls = %d after a non-string answer, want 0", got)
	}
}

func TestCloseDuringHandshakeIsIgnored(t *testing.T) {
	var flushes, destroys atomic.Int32
	started := make(chan struct{})
	release := make(chan struct{})
	destroyed := make(chan struct{})
	var once sync.Once
	c := &closer{
		timeout: closeTimeout,
		flush: func(context.Context) (bool, error) {
			flushes.Add(1)
			once.Do(func() { close(started) })
			<-release
			return true, nil
		},
		ask: func(context.Context) (string, error) {
			t.Error("ask called during handshake")
			return closeAnswerCancel, nil
		},
		destroy: func() {
			destroys.Add(1)
			close(destroyed)
		},
	}

	first := &mygo.CloseEvent{}
	c.handleClose(first)
	select {
	case <-started:
	case <-time.After(2 * time.Second):
		t.Fatal("first close did not start flushing")
	}

	second := &mygo.CloseEvent{}
	c.handleClose(second)
	if !first.DefaultPrevented() || !second.DefaultPrevented() {
		t.Fatal("a close event was not prevented")
	}

	close(release)
	select {
	case <-destroyed:
	case <-time.After(2 * time.Second):
		t.Fatal("window was not destroyed after flush succeeded")
	}

	if got := flushes.Load(); got != 1 {
		t.Fatalf("flush calls = %d, want 1 (second close must not flush again)", got)
	}
	if got := destroys.Load(); got != 1 {
		t.Fatalf("destroy calls = %d, want 1", got)
	}
}
