package service

import (
	"context"
	"time"

	"github.com/egoist/mygo"
	"go.uber.org/zap"

	"tangzhi/internal/logx"
)

const slowRequest = 200 * time.Millisecond

// Bridge 的日志不记 detail：它可能是文件名，文件名就是笔记标题。
func Bridge(ctx context.Context, call mygo.CallInfo, next func(context.Context) (any, error)) (any, error) {
	start := time.Now()
	res, err := next(ctx)
	ms := time.Since(start).Milliseconds()

	log := logx.For(logx.Bridge)
	switch failed, isResult := res.(Result); {
	case err != nil:
		log.Error(call.Method, zap.Int64("ms", ms), logx.SysCode(err))
	case isResult && !failed.OK:
		log.Error(call.Method, zap.Int64("ms", ms), zap.Int("code", failed.Code))
	case time.Since(start) > slowRequest:
		log.Debug(call.Method, zap.Int64("ms", ms))
	}
	return res, err
}
