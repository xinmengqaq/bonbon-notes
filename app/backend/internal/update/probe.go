package update

import (
	"context"
	"io"
	"net/http"
	"sort"
	"sync"
	"time"
)

const probeRange = "bytes=0-0"

var probeAttemptTimeout = 3 * time.Second

// probeURL 测试可替换，用来注入延迟或探测失败，不依赖真实网络与固定等待。
var probeURL = probeCandidate

// probeCandidate 用最小 Range GET 测到首个响应字节的时间，包含重定向；只用于排序候选。
func probeCandidate(ctx context.Context, rawURL string) (time.Duration, bool) {
	probeCtx, cancel := context.WithTimeout(ctx, probeAttemptTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(probeCtx, http.MethodGet, rawURL, nil)
	if err != nil {
		return 0, false
	}
	req.Header.Set("Range", probeRange)
	start := time.Now()
	resp, err := httpClient.Do(req)
	if err != nil {
		return 0, false
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK && resp.StatusCode != http.StatusPartialContent {
		return 0, false
	}
	var first [1]byte
	if _, err := io.ReadFull(resp.Body, first[:]); err != nil {
		return 0, false
	}
	return time.Since(start), true
}

// rankCandidates 并发探测全部候选并按延迟稳定排序；探测失败的候选排在成功候选之后，
// 全部失败时保持原顺序。探测只影响顺序，不替代后续完整下载与摘要校验。
func rankCandidates(ctx context.Context, candidates []candidate) ([]candidate, error) {
	if len(candidates) < 2 {
		return candidates, nil
	}
	type ranked struct {
		candidate candidate
		latency   time.Duration
		ok        bool
	}
	results := make([]ranked, len(candidates))
	var wg sync.WaitGroup
	for i, c := range candidates {
		results[i].candidate = c
		wg.Add(1)
		go func(index int, url string) {
			defer wg.Done()
			results[index].latency, results[index].ok = probeURL(ctx, url)
		}(i, c.url)
	}
	wg.Wait()
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	sort.SliceStable(results, func(i, j int) bool {
		if results[i].ok != results[j].ok {
			return results[i].ok
		}
		if !results[i].ok {
			return false
		}
		return results[i].latency < results[j].latency
	})
	ordered := make([]candidate, len(results))
	for i := range results {
		ordered[i] = results[i].candidate
	}
	return ordered, nil
}
