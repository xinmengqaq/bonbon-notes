package service

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/egoist/mygo"
)

func TestOldLibraryBroadcastPausesAcrossSwitchAndKeepsItsGeneration(t *testing.T) {
	appData, rootA, rootB := t.TempDir(), t.TempDir(), t.TempDir()
	writeNote(t, rootA, "notes/a.md", "---\nid: X\n---\nA 原正文\n")
	writeNote(t, rootA, "notes/b.md", "---\nid: Y\n---\nA 将删除\n")
	writeNote(t, rootB, "notes/a.md", "---\nid: X\n---\nB 正文不同\n")
	s := startServiceAt(t, appData, rootA)
	genA := bootStateOf(t, s).Gen
	if genA == 0 {
		t.Fatal("initial library generation = 0")
	}
	if notes := listed(t, s); len(notes) != 2 {
		t.Fatalf("setup List() = %v", notes)
	}

	writeNote(t, rootA, "notes/a.md", "---\nid: X\n---\nA 外部改长\n")
	if err := os.Remove(filepath.Join(rootA, "notes", "b.md")); err != nil {
		t.Fatal(err)
	}
	writeNote(t, rootA, "notes/c.md", "---\nid: Z\n---\nA 新增\n")

	var mu sync.Mutex
	var got []WatchEvent
	paused := make(chan struct{})
	release := make(chan struct{})
	var once sync.Once
	s.emitChange = func(ev WatchEvent) {
		mu.Lock()
		got = append(got, ev)
		mu.Unlock()
		once.Do(func() {
			close(paused)
			<-release
		})
	}
	done := make(chan struct{})
	go func() {
		s.pollWatch()
		close(done)
	}()
	select {
	case <-paused:
	case <-time.After(3 * time.Second):
		t.Fatal("A broadcast did not pause")
	}

	// 在 A 的广播暂停期间切到 B；B 与 A 有同 ID 同路径但不同正文的笔记。
	oldPick := pickDirectory
	t.Cleanup(func() { pickDirectory = oldPick })
	pickDirectory = func(mygo.OpenDialogOptions) ([]string, error) { return []string{rootB}, nil }
	res := s.PickRoot(context.Background())
	if !res.OK {
		t.Fatalf("PickRoot(B) = %+v", res)
	}
	infoB, ok := res.Data.(Root)
	if !ok || infoB.Path != rootB || infoB.Gen <= genA {
		t.Fatalf("PickRoot(B) data = %#v, want path and a new generation", res.Data)
	}
	genB := infoB.Gen
	stateB := bootStateOf(t, s)
	if stateB.Root == nil || *stateB.Root != rootB || stateB.Gen != genB {
		t.Fatalf("BootState after switching to B = %+v, want root B gen %d", stateB, genB)
	}
	listRes := s.List()
	listB, isList := listRes.Data.(ListData)
	if !listRes.OK || !isList || listB.Gen != genB || len(listB.Notes) != 1 || listB.Notes[0].Body != "B 正文不同\n" {
		t.Fatalf("List(B) = %+v, want only B's note at gen %d", listRes, genB)
	}
	pathsBefore, seenBefore := snapshotServiceIndex(s)

	close(release)
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("A broadcast did not finish after release")
	}

	mu.Lock()
	events := slices.Clone(got)
	mu.Unlock()
	if len(events) != 3 {
		t.Fatalf("A events = %+v, want added, updated and removed", events)
	}
	byPath := map[string]WatchEvent{}
	for _, ev := range events {
		if ev.Gen != genA {
			t.Errorf("old-library event carries gen %d, want %d: %+v", ev.Gen, genA, ev)
		}
		byPath[ev.Path] = ev
	}
	if ev := byPath["notes/a.md"]; ev.Kind != "updated" || ev.Note == nil || ev.Note.Body != "A 外部改长\n" {
		t.Errorf("A updated event = %+v", ev)
	}
	if ev := byPath["notes/b.md"]; ev.Kind != "removed" || ev.ID != "Y" {
		t.Errorf("A removed event = %+v", ev)
	}
	if ev := byPath["notes/c.md"]; ev.Kind != "added" || ev.Note == nil || ev.Note.ID != "Z" {
		t.Errorf("A added event = %+v", ev)
	}

	// A 的迟到广播和旧事件都不能改动 B 的索引、正文或基线。
	listAgain := s.List()
	listA2, _ := listAgain.Data.(ListData)
	if !listAgain.OK || listA2.Gen != genB || len(listA2.Notes) != 1 || listA2.Notes[0].Body != "B 正文不同\n" {
		t.Errorf("List(B) after late A events = %+v", listAgain)
	}
	assertServiceIndexUnchanged(t, s, pathsBefore, seenBefore)
	if body := readFile(t, filepath.Join(rootB, "notes", "a.md")); body != "---\nid: X\n---\nB 正文不同\n" {
		t.Errorf("B disk file changed after A events: %q", body)
	}

	// B 的第一条真实事件要带新会话的代际。
	writeNote(t, rootB, "notes/new.md", "---\nid: N\n---\nB 新事件\n")
	s.pollWatch()
	mu.Lock()
	events = slices.Clone(got)
	mu.Unlock()
	if len(events) != 4 {
		t.Fatalf("events after B add = %+v, want 4", events)
	}
	last := events[3]
	if last.Kind != "added" || last.Gen != genB || last.Note == nil || last.Note.Path != "notes/new.md" || last.Note.ID != "N" {
		t.Errorf("B first event = %+v, want added at gen %d", last, genB)
	}
}

func TestLibraryGenerationAdvancesOnSwitchUnbindAndReenable(t *testing.T) {
	appData, rootA, rootB := t.TempDir(), t.TempDir(), t.TempDir()
	writeNote(t, rootA, "notes/a.md", "---\nid: a\n---\nA\n")
	writeNote(t, rootB, "notes/b.md", "---\nid: b\n---\nB\n")
	s := startServiceAt(t, appData, rootA)
	oldPick := pickDirectory
	t.Cleanup(func() { pickDirectory = oldPick })
	requireGen := func(root string, prev uint64) uint64 {
		t.Helper()
		pickDirectory = func(mygo.OpenDialogOptions) ([]string, error) { return []string{root}, nil }
		res := s.PickRoot(context.Background())
		if !res.OK {
			t.Fatalf("PickRoot(%s) = %+v", root, res)
		}
		info, ok := res.Data.(Root)
		if !ok || info.Path != root || info.Gen <= prev {
			t.Fatalf("PickRoot(%s) data = %#v, want gen > %d", root, res.Data, prev)
		}
		state := bootStateOf(t, s)
		if state.Root == nil || *state.Root != root || state.Gen != info.Gen {
			t.Fatalf("BootState after pick %s = %+v, want gen %d", root, state, info.Gen)
		}
		list := s.List()
		data, isList := list.Data.(ListData)
		if !list.OK || !isList || data.Gen != info.Gen {
			t.Fatalf("List after pick %s = %+v, want gen %d", root, list, info.Gen)
		}
		return info.Gen
	}

	state := bootStateOf(t, s)
	if state.Root == nil || *state.Root != rootA || state.Gen == 0 {
		t.Fatalf("initial BootState = %+v", state)
	}
	initialList := s.List()
	if data, ok := initialList.Data.(ListData); !ok || data.Gen != state.Gen {
		t.Fatalf("initial List = %+v, want gen %d", initialList, state.Gen)
	}

	genB := requireGen(rootB, state.Gen)
	genA2 := requireGen(rootA, genB)  // A -> B -> A 必须是新代际
	genA3 := requireGen(rootA, genA2) // 重新启用同一路径也递增
	if res := s.UnbindRoot(); !res.OK {
		t.Fatalf("UnbindRoot() = %+v", res)
	}
	unbound := bootStateOf(t, s)
	if unbound.Root != nil || unbound.Gen <= genA3 {
		t.Fatalf("BootState after unbind = %+v, want no root and gen > %d", unbound, genA3)
	}
	if list := s.List(); true {
		data, ok := list.Data.(ListData)
		if !list.OK || !ok || data.Gen != unbound.Gen || len(data.Notes) != 0 {
			t.Fatalf("List after unbind = %+v, want empty notes at gen %d", list, unbound.Gen)
		}
	}
	genA4 := requireGen(rootA, unbound.Gen)
	if state := bootStateOf(t, s); state.Gen != genA4 || state.Root == nil || *state.Root != rootA {
		t.Fatalf("BootState after re-enabling A = %+v, want root A gen %d", state, genA4)
	}

	// 选夹取消不改代际。
	beforeCancel := bootStateOf(t, s).Gen
	pickDirectory = func(mygo.OpenDialogOptions) ([]string, error) { return nil, nil }
	cancel := s.PickRoot(context.Background())
	if !cancel.OK || cancel.Data != nil {
		t.Fatalf("PickRoot(cancel) = %+v", cancel)
	}
	if after := bootStateOf(t, s); after.Gen != beforeCancel || after.Root == nil || *after.Root != rootA {
		t.Errorf("BootState after cancel = %+v, want unchanged gen %d root A", after, beforeCancel)
	}
}
