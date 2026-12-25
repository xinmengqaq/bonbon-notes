package note

import (
	"crypto/sha256"
	"strings"
)

// Only the independent preview and comparison evidence survive the scan.
type bodyIndex struct {
	sum     [32]byte
	preview string
}

func (n Note) IndexEntry() Note {
	if n.index != nil {
		return n
	}
	end := len(n.Body)
	count := 0
	for i := range n.Body {
		if count == 512 {
			end = i
			break
		}
		count++
	}
	n.index = &bodyIndex{sha256.Sum256([]byte(n.Body)), strings.Clone(n.Body[:end])}
	n.Body = ""
	n.extra = nil
	n.prefix = ""
	return n
}
func (n Note) Indexed() bool   { return n.index != nil }
func (n Note) Preview() string { return n.IndexEntry().index.preview }
func (n Note) SameBody(m Note) bool {
	if n.index == nil && m.index == nil {
		return n.Body == m.Body
	}
	if n.index == m.index {
		return true
	}
	return n.IndexEntry().index.sum == m.IndexEntry().index.sum
}
