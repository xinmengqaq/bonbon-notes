// Package atomic 管单个文件怎么不写坏：临时文件 → fsync → rename（或新建时无覆盖落位）。
package atomic

import (
	"crypto/rand"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
)

// failAt 只给 danger 验收注入失败点；正常构建里是 nil。
var failAt func(step string) error

func hit(step string) error {
	if failAt != nil {
		return failAt(step)
	}
	return nil
}

type Error struct {
	Path string
	Err  error
}

func (e *Error) Error() string { return fmt.Sprintf("atomic: write %s: %v", e.Path, e.Err) }
func (e *Error) Unwrap() error { return e.Err }

// tmpName 只认 Write 留下的临时文件；放宽它，Sweep 就会删到用户的文件。
var tmpName = regexp.MustCompile(`\.[A-Z2-7]{26}\.tmp$`)

// Write 落位前失败时原文件不动；落位后的注入故障（只用于测试）会返回错误但目标已是完整的新内容。
// 只有进程被杀才会在目标旁留下 .tmp；这里允许替换目标，新建请用 WriteNew，它保证落位时目标不存在。
func Write(path string, data []byte) error {
	_, err := WriteIf(path, data, nil)
	return err
}

// WriteIf 与 Write 一样，只是落位前先跑 check；check 返回错误就不替换目标。
// 返回写进去那份文件在落位前的 mtime（Unix 毫秒）：落位之后目标可能被别的程序改过，
// 下一次保存要靠这个值发现，不能拿事后 stat 的结果当令牌。
// 失败分两段：落位前（含 check）失败原文件不动；落位后的注入故障目标已经是完整的新内容。
func WriteIf(path string, data []byte, check func() error) (int64, error) {
	return writeFile(path, data, check, false)
}

// WriteNew 新建一个文件：目标已存在时不覆盖，返回包装了 fs.ErrExist 的错误并清理临时文件。
// 返回的 mtime 同样是落位前那份文件的修改时间，不能落位后再 stat。
func WriteNew(path string, data []byte) (int64, error) {
	return writeFile(path, data, nil, true)
}

func writeFile(path string, data []byte, check func() error, noReplace bool) (int64, error) {
	if err := hit("before"); err != nil {
		return 0, &Error{path, err}
	}
	tmp := path + "." + rand.Text() + ".tmp"
	f, err := os.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o666)
	if err != nil {
		return 0, &Error{path, err}
	}
	defer os.Remove(tmp)

	_, werr := f.Write(data)
	if werr == nil {
		werr = hit("write")
	}
	if werr == nil {
		werr = f.Sync()
	}
	var mtime int64
	if werr == nil {
		// 取不到 mtime 就返回 0：下一次保存会当外部改动拦下，不会覆盖别人的写入。
		if info, serr := f.Stat(); serr == nil {
			mtime = info.ModTime().UnixMilli()
		}
	}
	if cerr := f.Close(); werr == nil {
		werr = cerr
	}
	if werr == nil {
		werr = hit("fsync")
	}
	if werr == nil && check != nil {
		werr = check()
	}
	if werr == nil {
		werr = hit("place")
	}
	if werr == nil {
		if noReplace {
			werr = PlaceNew(tmp, path)
		} else {
			werr = os.Rename(tmp, path)
		}
	}
	if werr != nil {
		return 0, &Error{path, werr}
	}
	if err := hit("rename"); err != nil {
		return 0, &Error{path, err}
	}
	return mtime, nil
}

// PlaceNew 把 src 无覆盖地放到 dst：目标已存在时返回包装 fs.ErrExist 的错误。
// 只在同卷内原子移动，不先 stat 再 rename，也不复制；各平台实现见 place_*.go。
func PlaceNew(src, dst string) error {
	return placeNew(src, dst)
}

// Sweep 清掉进程被杀后留下的临时文件。
func Sweep(dirs ...string) {
	for _, dir := range dirs {
		filepath.WalkDir(dir, func(path string, d os.DirEntry, err error) error {
			if err == nil && !d.IsDir() && tmpName.MatchString(d.Name()) {
				return os.Remove(path)
			}
			return nil
		})
	}
}

// SweepFlat 只清 dir 这一层的临时文件，不递归用户目录。
func SweepFlat(dir string) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	for _, ent := range entries {
		if !ent.IsDir() && tmpName.MatchString(ent.Name()) {
			os.Remove(filepath.Join(dir, ent.Name()))
		}
	}
}
