package service

import (
	"encoding/base64"
	"errors"
	"net/http"
	"strings"

	"go.uber.org/zap"

	"tangzhi/internal/logx"
	"tangzhi/internal/media"
)

var errBadImageData = errors.New("service: the image data is not base64")

// CoverInput 是封面参数：Data 为空表示去掉封面，非空是 base64 或 data:image/...;base64,...。
type CoverInput struct {
	Data string `json:"data"`
}

// ImageInput 是 SaveImage 的入参；Data 的写法与封面相同。
type ImageInput struct {
	ID   string `json:"id"`
	Data string `json:"data"`
}

// MediaHandler 是页面取封面与插图的协议处理器。
// 写成包级函数：Service 的导出方法都会被绑给页面，别把 Handler 暴露成方法。
func MediaHandler(s *Service) http.Handler {
	return media.Handler(func() string {
		s.mu.Lock()
		defer s.mu.Unlock()
		if s.root == nil {
			return ""
		}
		return *s.root
	})
}

// saveImage 立刻落盘并返回相对路径：前端的 blob 预览地址刷新就丢，不能等保存定时器。
func (s *Service) saveImage(in ImageInput) (any, error) {
	tok := s.captureRoot()
	syncPoint("SaveImage:captured")
	if _, err := s.precheckImageTarget(tok, in.ID); err != nil {
		return nil, err
	}
	data, err := decodeImage(in.Data)
	if err != nil {
		return nil, err
	}
	f, err := media.Prepare(media.Inline, in.ID, data, s.now())
	if err != nil {
		return nil, err
	}
	// 缩放完再拿写锁核对发起时的根与索引：期间换库或删了这篇都不能写。
	s.saveMu.Lock()
	defer s.saveMu.Unlock()
	root, _, err := s.resolveNoteForToken(tok, in.ID)
	if errors.Is(err, errNoRoot) {
		return nil, errNoteNotFound
	}
	if err != nil {
		return nil, err
	}
	if err := media.Write(root, f); err != nil {
		return nil, writeError(err)
	}
	logx.For(logx.Store).Debug("SavedImage", zap.String("id", in.ID), zap.String("path", f.Rel), zap.Int("size", len(f.Data)))
	return f.Rel, nil
}

// precheckImageTarget 在解码前按请求发起时的根核对 id 存在且唯一。
func (s *Service) precheckImageTarget(tok rootToken, id string) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	curHas := s.root != nil
	if curHas != tok.has || s.rootGen != tok.gen || (tok.has && *s.root != tok.root) {
		return "", errStaleRoot
	}
	if s.root == nil {
		return "", errNoteNotFound
	}
	rels := s.paths[id]
	if len(rels) == 0 {
		return "", errNoteNotFound
	}
	if len(rels) > 1 {
		return "", errAmbiguousID
	}
	return rels[0], nil
}

// coverBytes 解码封面参数；nil 和空串都表示这次没有新图。
func coverBytes(in *CoverInput) ([]byte, error) {
	if in == nil || in.Data == "" {
		return nil, nil
	}
	return decodeImage(in.Data)
}

// decodeImage 接受纯 base64 和 data URL 两种写法；坏数据不往磁盘走一步。
func decodeImage(data string) ([]byte, error) {
	if rest, ok := strings.CutPrefix(data, "data:"); ok {
		_, payload, found := strings.Cut(rest, ",")
		if !found {
			return nil, errBadImageData
		}
		data = payload
	}
	b, err := base64.StdEncoding.DecodeString(data)
	if err == nil {
		return b, nil
	}
	// 有的调用方不补结尾的 =。
	if b, rawErr := base64.RawStdEncoding.DecodeString(data); rawErr == nil {
		return b, nil
	}
	return nil, errBadImageData
}
