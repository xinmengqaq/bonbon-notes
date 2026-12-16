// Package watch 发现库里的 md 文件被别的程序改过；怎么处理变化归 service。
package watch

import (
	"os"
	"path/filepath"
	"sort"

	"tangzhi/internal/library"
)

// Kind 是一次轮询里相对上次确认归一的变化。
type Kind int

const (
	Added Kind = iota
	Modified
	Removed
)

// Entry 是判断文件变没变的最小信息：mtime 与大小。
type Entry struct {
	MTime int64
	Size  int64
}

// Change 是一条待处理的文件变化；Size 取变化后（删除时取删除前）的大小，只用于日志。
type Change struct {
	Path string
	Kind Kind
	Size int64
}

// ScanResult 区分成功取到信息的文件与暂时取不到信息的路径：
// 只要 Unreadable 非空，这一轮扫描就不完整，不能据此批量报告删除。
type ScanResult struct {
	Entries    map[string]Entry
	Unreadable []string
}

// Watcher 保存上一次确认过的 md 快照、自己刚写完的戳与待重试路径。
// 不是并发安全的：service 用同一把写锁串行化轮询、确认与所有写操作。
type Watcher struct {
	root    string
	base    map[string]Entry // 已确认的基线：读取成功并 Confirm 后才推进
	own     map[string]Entry // 自己刚写完的戳
	retry   map[string]bool  // 读取失败过的路径，下一轮必须重报直到确认成功
	scanned map[string]Entry // 本轮扫描到的条目，Confirm 用它推进基线
}

func New() *Watcher {
	return &Watcher{own: map[string]Entry{}, retry: map[string]bool{}}
}

// statFile 测试可注入单文件 Stat 失败，验证扫描不完整时不报告删除。
var statFile = os.Stat

// Scan 列库里所有 md 的 mtime + size，不读正文。
// 目录扫描失败返回错误；单个文件 Stat 失败（不存在、权限或 I/O）记入 Unreadable，
// 不当作确定删除；正文读取失败由 service 按路径登记重试，不由这里区分。
func Scan(root string) (ScanResult, error) {
	rels, err := library.Scan(root)
	if err != nil {
		return ScanResult{}, err
	}
	result := ScanResult{Entries: make(map[string]Entry, len(rels))}
	for _, rel := range rels {
		full := filepath.Join(root, filepath.FromSlash(rel))
		info, err := statFile(full)
		if err != nil {
			// 枚举后消失或暂时 Stat 不了都不是“确定删除”：记入待重试，下一轮再看。
			result.Unreadable = append(result.Unreadable, rel)
			continue
		}
		if info.IsDir() {
			result.Unreadable = append(result.Unreadable, rel)
			continue
		}
		result.Entries[rel] = Entry{MTime: info.ModTime().UnixMilli(), Size: info.Size()}
	}
	sort.Strings(result.Unreadable)
	return result, nil
}

// Reset 把当前磁盘当成新的基线：启动、换库根后调用，已有的文件不算外部新增。
func (w *Watcher) Reset(root string) error {
	if root == "" {
		w.root, w.base, w.own, w.retry, w.scanned = "", nil, map[string]Entry{}, map[string]bool{}, nil
		return nil
	}
	res, err := Scan(root)
	if err != nil {
		return err
	}
	w.root, w.base = root, res.Entries
	if w.base == nil {
		w.base = map[string]Entry{}
	}
	w.own = map[string]Entry{}
	w.retry = map[string]bool{}
	w.scanned = res.Entries
	return nil
}

// RecordWrite 记下我们自己刚写完的 md 的 mtime + size，并把它作为该路径的已确认基线。
// 新建/复制的路径原本不在 base 里，不补上就会漏掉紧接的外部删除或改名；
// 外部随后覆盖它时戳对不上，仍按外部改动报告。
func (w *Watcher) RecordWrite(rel string, mtime, size int64) {
	if w.own == nil {
		w.own = map[string]Entry{}
	}
	if w.base == nil {
		w.base = map[string]Entry{}
	}
	entry := Entry{MTime: mtime, Size: size}
	w.own[rel] = entry
	w.base[rel] = entry
	delete(w.retry, rel)
}

// RecordRemove 记下我们自己删掉或改名挪走的 md：从基线里拿掉，下一次轮询不报删除。
func (w *Watcher) RecordRemove(rel string) {
	delete(w.base, rel)
	delete(w.own, rel)
	delete(w.retry, rel)
}

// MarkRetry 登记暂时读不了正文的路径（例如 List 跳过的那篇）；下一轮必须重读直到 Confirm。
func (w *Watcher) MarkRetry(root string, paths []string) {
	if w.root != root || w.root == "" || len(paths) == 0 {
		return
	}
	if w.retry == nil {
		w.retry = map[string]bool{}
	}
	for _, rel := range paths {
		w.retry[rel] = true
	}
}

// Confirm 在 service 成功读取/发布（或确认删除）后推进该路径的基线并清除重试标记。
// 用本轮扫描到的戳推进：扫描后又发生的变化留给下一轮继续报告。
func (w *Watcher) Confirm(root, rel string) {
	if w.root != root {
		return
	}
	if w.base == nil {
		w.base = map[string]Entry{}
	}
	if cur, ok := w.scanned[rel]; ok {
		w.base[rel] = cur
	} else {
		delete(w.base, rel)
	}
	delete(w.retry, rel)
}

// Poll 扫描当前库并返回相对已确认基线的变化；未 Confirm 的变化下一轮还会再报。
// 有路径暂时读不了（扫描不完整）时不报告任何删除，避免把改名源提前当成删除。
func (w *Watcher) Poll(root string) ([]Change, error) {
	res, err := Scan(root)
	if err != nil {
		return nil, err
	}
	if w.root != root || w.base == nil {
		w.root, w.base = root, res.Entries
		if w.base == nil {
			w.base = map[string]Entry{}
		}
		w.own = map[string]Entry{}
		w.retry = map[string]bool{}
		w.scanned = res.Entries
		return nil, nil
	}
	w.scanned = res.Entries
	unreadable := make(map[string]bool, len(res.Unreadable))
	for _, rel := range res.Unreadable {
		unreadable[rel] = true
	}

	for rel, cur := range res.Entries {
		own, ok := w.own[rel]
		if !ok {
			continue
		}
		delete(w.own, rel)
		if own == cur {
			// 自己写的：不报事件，直接把基线推进到这个戳并清掉待重试。
			w.base[rel] = cur
			delete(w.retry, rel)
		}
		// 我们自己写完之后又被别人改过：那次自己的戳作废，按外部改动处理。
	}
	// 自己的写记录只对当前存在的路径有意义；确认消失的路径清掉旧记录，Stat 失败仍保留。
	for rel := range w.own {
		if _, ok := res.Entries[rel]; !ok && !unreadable[rel] {
			delete(w.own, rel)
		}
	}

	var changes []Change
	for rel, cur := range res.Entries {
		old, had := w.base[rel]
		if had && old == cur && !w.retry[rel] {
			continue
		}
		kind := Added
		if had {
			kind = Modified
		}
		changes = append(changes, Change{Path: rel, Kind: kind, Size: cur.Size})
	}
	// 只有确认不在磁盘上的重试路径才清标记；Stat 失败只是暂时不确定，下一轮还要重试。
	for rel := range w.retry {
		if _, ok := res.Entries[rel]; ok || unreadable[rel] {
			continue
		}
		delete(w.retry, rel)
	}
	if len(res.Unreadable) == 0 {
		for rel, old := range w.base {
			if _, ok := res.Entries[rel]; ok {
				continue
			}
			changes = append(changes, Change{Path: rel, Kind: Removed, Size: old.Size})
		}
	}
	sort.Slice(changes, func(i, j int) bool { return changes[i].Path < changes[j].Path })
	return changes, nil
}
