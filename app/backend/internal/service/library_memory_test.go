package service

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func BenchmarkLibraryStartup(b *testing.B) {
	b.Run("List", func(b *testing.B) { benchmarkLibrary(b, fullNotes) })
	b.Run("Catalog", func(b *testing.B) { benchmarkLibrary(b, directoryOnly) })
}
func benchmarkLibrary(b *testing.B, mode libraryView) {
	root := b.TempDir()
	for i := range 512 {
		data := fmt.Sprintf("# Note %d ", i) + strings.Repeat("Alpha0123456789X", 2048)
		if err := os.WriteFile(filepath.Join(root, fmt.Sprintf("%04d.md", i)), []byte(data), 0600); err != nil {
			b.Fatal(err)
		}
	}
	var before, after runtime.MemStats
	runtime.GC()
	runtime.ReadMemStats(&before)
	var svc *Service
	var size int
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		svc = &Service{root: &root, rootGen: 1}
		data, err := svc.scanLibrary(mode)
		if err != nil {
			b.Fatal(err)
		}
		wire, err := json.Marshal(data)
		if err != nil {
			b.Fatal(err)
		}
		size = len(wire)
		if len(svc.seen) != 512 {
			b.Fatal(len(svc.seen))
		}
	}
	b.StopTimer()
	runtime.GC()
	runtime.ReadMemStats(&after)
	runtime.KeepAlive(svc)
	b.ReportMetric(float64(size), "wire-B")
	b.ReportMetric(float64(int64(after.HeapAlloc)-int64(before.HeapAlloc)), "live-B")
}
