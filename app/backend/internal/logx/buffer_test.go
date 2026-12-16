package logx

import (
	"encoding/json"
	"path/filepath"
	"regexp"
	"strconv"
	"sync"
	"testing"
	"time"

	"go.uber.org/zap"
	"go.uber.org/zap/zapcore"
)

func capture() (*state, func() [][]byte) {
	var mu sync.Mutex
	var got [][]byte
	s := newState(func(lines [][]byte) error {
		mu.Lock()
		got = append(got, lines...)
		mu.Unlock()
		return nil
	})
	return s, func() [][]byte {
		mu.Lock()
		defer mu.Unlock()
		return got
	}
}

func TestRingDropsOldestWhenFull(t *testing.T) {
	s := newState(nil)
	for i := range ringSize + 88 {
		s.Write([]byte(strconv.Itoa(i) + "\n"))
	}
	lines := s.take()
	if len(lines) != ringSize {
		t.Fatalf("kept %d lines, want %d", len(lines), ringSize)
	}
	if first, last := string(lines[0]), string(lines[len(lines)-1]); first != "88\n" || last != "599\n" {
		t.Errorf("kept %q..%q, want 88..599: when full, the oldest go first", first, last)
	}
	if again := s.take(); again != nil {
		t.Errorf("%d lines are still in the buffer after take", len(again))
	}
}

func TestLinesAreFlatJSON(t *testing.T) {
	s, _ := capture()
	log := zap.New(zapcore.NewCore(zapcore.NewJSONEncoder(encoderConfig()), s, zapcore.DebugLevel)).
		With(zap.String("scope", "store"))

	log.Error("TxnCommit", zap.Int("code", 2008), zap.String("id", "7f3a2c"))
	log.Info("Ready", zap.Bool("root", false))

	lines := s.take()
	if len(lines) != 2 {
		t.Fatalf("got %d lines, want 2", len(lines))
	}
	var got map[string]any
	if err := json.Unmarshal(lines[0], &got); err != nil {
		t.Fatalf("not JSON: %v", err)
	}
	want := map[string]any{"level": "ERROR", "op": "TxnCommit", "scope": "store", "code": float64(2008), "id": "7f3a2c"}
	for k, v := range want {
		if got[k] != v {
			t.Errorf("field %s = %v, want %v (line: %s)", k, got[k], v, lines[0])
		}
	}
	if len(got) != len(want)+1 {
		t.Errorf("line has %v, want exactly the fields %v plus ts", got, want)
	}
	stamp, _ := got["ts"].(string)
	if !regexp.MustCompile(`^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}[+-]\d{4}$`).MatchString(stamp) {
		t.Errorf("ts = %q, want local time with milliseconds", stamp)
	}
	if lines[0][len(lines[0])-1] != '\n' {
		t.Error("a line must end with a newline")
	}
}

func TestDebugFollowsBuildType(t *testing.T) {
	dev, artifact := newLogger(true), newLogger(false)
	t.Cleanup(func() {
		dev.state.stop(time.Second)
		artifact.state.stop(time.Second)
	})

	if artifact.For(Store).Core().Enabled(zapcore.DebugLevel) {
		t.Error("an artifact build must not log DEBUG")
	}
	if !dev.For(Store).Core().Enabled(zapcore.DebugLevel) {
		t.Error("a development build must log DEBUG")
	}
}

func TestStopDrainsBeforeExit(t *testing.T) {
	s, got := capture()
	go s.loop()
	s.Write([]byte("a\n"))
	s.Write([]byte("b\n"))

	s.stop(time.Second)

	if lines := got(); len(lines) != 2 || string(lines[0]) != "a\n" || string(lines[1]) != "b\n" {
		t.Errorf("the sink got %d lines, want both in order", len(lines))
	}
	if left := s.take(); left != nil {
		t.Errorf("%d lines were never written", len(left))
	}
}

func TestOpenFallsBackWhenTheDirectoryCannotBeMade(t *testing.T) {
	blocked := filepath.Join(t.TempDir(), "a-file")
	if err := writeLine(blocked, "x"); err != nil {
		t.Fatal(err)
	}
	l := newLogger(false)
	t.Cleanup(func() { l.state.stop(time.Second) })

	if l.open(filepath.Join(blocked, "logs")) {
		t.Error("open() must fail when the logs directory cannot be created")
	}
}
