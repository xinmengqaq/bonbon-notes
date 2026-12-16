package main

import (
	"context"
	"errors"
	"sync/atomic"
	"time"

	"github.com/egoist/mygo"

	"tangzhi/internal/logx"
)

// closeTimeout 是页面回答 window.__flush() 的时限；到点按没存完处理，
// 窗口在这个时限内不会被 Destroy。
const closeTimeout = 2 * time.Second

// errNoPage 表示窗口没有页面；errNoAnswer 表示页面回的不是约定的字符串。
// 两者都和 Eval 失败一样按“问不到用户”处理：留窗。
var (
	errNoPage   = errors.New("close: window has no page")
	errNoAnswer = errors.New("close: page answered with a non-string")
)

// 页面 __closeAsk 的三种回答；其它字符串按取消处理。
const (
	closeAnswerRetry  = "retry"
	closeAnswerClose  = "close"
	closeAnswerCancel = "cancel"
)

// closer 是一次关窗握手；flush / ask / destroy 是单测的替换点。
type closer struct {
	closing atomic.Bool
	timeout time.Duration
	flush   func(context.Context) (bool, error)
	ask     func(context.Context) (string, error)
	destroy func()
}

// newCloser 把握手接到真实窗口。页面不存在也照常问一次，问不到就留窗；
// 这里不预判页面是否还在。
func newCloser(win *mygo.Window) *closer {
	return &closer{
		timeout: closeTimeout,
		flush:   func(ctx context.Context) (bool, error) { return pageFlush(win.Page(), ctx) },
		ask:     func(ctx context.Context) (string, error) { return pageAsk(win.Page(), ctx) },
		destroy: win.Destroy,
	}
}

// handleClose 每次先 PreventDefault：后端不知道页面有没有没存的正文，一律先问。
// 握手途中再来的关闭直接丢掉，否则会并发两次 flush、弹出两个确认框。
func (c *closer) handleClose(e *mygo.CloseEvent) {
	e.PreventDefault()
	if !c.closing.CompareAndSwap(false, true) {
		return
	}
	go func() {
		defer c.closing.Store(false)
		c.handshake()
	}()
}

func (c *closer) handshake() {
	for {
		ok, err := c.flushOnce()
		if ok {
			c.destroy()
			return
		}
		// 页面回 false、Eval 报错、超时都只记 op 和 syscode，不记标题正文。
		logx.For(logx.Store).Warn("CloseFlush", logx.SysCode(err))

		// 等的是用户，不设超时；页面答不上来只留窗，不回退系统消息框。
		answer, err := c.ask(context.Background())
		if err != nil {
			logx.For(logx.Store).Warn("CloseFlush", logx.SysCode(err))
			return
		}
		switch answer {
		case closeAnswerRetry:
			continue // 只有用户点重试才再 flush，不再自动重试
		case closeAnswerClose:
			c.destroy()
			return
		case closeAnswerCancel:
			return
		default:
			return // 未知回答按取消处理，窗口留着
		}
	}
}

func (c *closer) flushOnce() (bool, error) {
	ctx, cancel := context.WithTimeout(context.Background(), c.timeout)
	defer cancel()
	ok, err := c.flush(ctx)
	if err != nil {
		return false, err
	}
	return ok, nil
}

// pageFlush 是 window.__flush() 的 Go 侧。只有页面明确回 true 才算存完：
// 报错、超时、页面没了、返回非 bool 都按没存完，避免草稿还在页面里时关窗。
func pageFlush(p *mygo.Page, ctx context.Context) (bool, error) {
	if p == nil {
		return false, errNoPage
	}
	v, err := p.EvalContext(ctx, "window.__flush()")
	if err != nil {
		return false, err
	}
	ok, isBool := v.(bool)
	return isBool && ok, nil
}

// pageAsk 是 window.__closeAsk() 的 Go 侧；确认框由页面画，后端只认字符串回答。
func pageAsk(p *mygo.Page, ctx context.Context) (string, error) {
	if p == nil {
		return "", errNoPage
	}
	v, err := p.EvalContext(ctx, "window.__closeAsk()")
	if err != nil {
		return "", err
	}
	return closeAnswer(v)
}

// closeAnswer 单独拎出来，是为了不依赖真实页面也能测非字符串回答。
func closeAnswer(v any) (string, error) {
	s, ok := v.(string)
	if !ok {
		return "", errNoAnswer
	}
	return s, nil
}
