package txn

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"tangzhi/internal/atomic"
	"tangzhi/internal/library"
)

// StagedDir 与 JournalDir 必须和笔记在同一个库根下：跨盘的 rename 不是原子的。
const (
	StagedDir  = library.StagedDir
	JournalDir = library.JournalDir

	kindPut    = "put"
	kindRemove = "remove"
)

type precondition int

const (
	preNew precondition = iota + 1
	preReplace
	preRemove
)

type effect struct {
	Kind   string `json:"kind"`
	Target string `json:"target"`
	New    string `json:"new,omitempty"`
	Old    string `json:"old,omitempty"`
	HadOld bool   `json:"hadOld"`
	Sum    string `json:"sum,omitempty"`    // 事务写入的新内容哈希
	OldSum string `json:"oldSum,omitempty"` // 原内容哈希：回滚时证明目标/备份确实是原版本

	data []byte // 正文只留在内存，不进 journal

	// mtime 是暂存文件落位前那一刻的修改时间，只给本次 Commit 用，不写进 journal。
	mtime int64
	// orig 是调用方 Put 时的原样目标（斜杠形式），Commit 要把 mtimes 按它返回。
	orig string
	// pre 是调用方表达的目标前提；只有内存里的本次 Commit 用，不写进 journal。
	pre precondition
}

type journal struct {
	ID      string   `json:"id"`
	Effects []effect `json:"effects"`
}

func journalPath(root, id string) string {
	return filepath.Join(root, JournalDir, id+".json")
}

// Sum 是事务旧版本证据与回滚比对的唯一哈希写法。
func Sum(data []byte) string {
	h := sha256.Sum256(data)
	return hex.EncodeToString(h[:])
}

func writeJournal(root string, j *journal) error {
	data, err := json.Marshal(j)
	if err != nil {
		return err
	}
	_, err = atomic.WriteNew(journalPath(root, j.ID), data)
	return err
}

// readJournal 逐项核对 journal：它可能来自用户文件夹，目标不能越出库根。
// HadOld 的效果必须带原内容哈希：缺了它，回滚时无法证明该放回原文件还是外部新版本。
func readJournal(path string) (journal, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return journal{}, err
	}
	var j journal
	if err := json.Unmarshal(data, &j); err != nil {
		return journal{}, err
	}
	if !plainName(j.ID) {
		return journal{}, fmt.Errorf("journal id is not a plain name")
	}
	for i, e := range j.Effects {
		ok := filepath.IsLocal(e.Target) && e.Target != "."
		if e.HadOld {
			ok = ok && plainName(e.Old) && isSum(e.OldSum)
		}
		if e.Kind == kindPut {
			ok = ok && plainName(e.New) && isSum(e.Sum)
		} else {
			ok = ok && e.Kind == kindRemove
		}
		if !ok {
			return journal{}, fmt.Errorf("effect %d is not a valid file effect inside the root", i)
		}
	}
	return j, nil
}

func isSum(s string) bool {
	if len(s) != sha256.Size*2 {
		return false
	}
	_, err := hex.DecodeString(s)
	return err == nil
}

func plainName(s string) bool {
	return s != "" && s != "." && s != ".." && filepath.Base(s) == s && !strings.ContainsAny(s, `/\:`)
}
