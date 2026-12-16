package tags

import (
	"errors"
	"slices"
	"strings"
	"testing"
)

func TestCleanTrimsDropsEmptyAndDedupes(t *testing.T) {
	cases := []struct {
		name string
		in   []string
		want []string
	}{
		{"trims", []string{"  日记  "}, []string{"日记"}},
		{"drops empty", []string{"", "   ", "\t"}, []string{}},
		{"dedupes after trim", []string{"a", " a ", "b", "a"}, []string{"a", "b"}},
		{"keeps inner spaces and punctuation", []string{"今日 计划", "#标签", "a,b", "a/b"}, []string{"今日 计划", "#标签", "a,b", "a/b"}},
	}
	for _, c := range cases {
		got, err := Clean(c.in)
		if err != nil {
			t.Errorf("%s: Clean() error = %v", c.name, err)
			continue
		}
		if !slices.Equal(got, c.want) {
			t.Errorf("%s: Clean() = %#v, want %#v", c.name, got, c.want)
		}
		if got == nil {
			t.Errorf("%s: Clean() returned nil, want a non-nil slice", c.name)
		}
	}
}

func TestCleanNilIsANonNilEmptySlice(t *testing.T) {
	got, err := Clean(nil)
	if err != nil {
		t.Fatalf("Clean(nil) error = %v", err)
	}
	if got == nil || len(got) != 0 {
		t.Errorf("Clean(nil) = %#v, want a non-nil empty slice", got)
	}
}

func TestCleanLimitsRuneCount(t *testing.T) {
	exact := strings.Repeat("字", MaxLen)
	got, err := Clean([]string{exact})
	if err != nil || !slices.Equal(got, []string{exact}) {
		t.Errorf("Clean(%d runes) = %#v, %v; want it accepted", MaxLen, got, err)
	}

	long := strings.Repeat("字", MaxLen+1)
	got, err = Clean([]string{long})
	if !errors.Is(err, ErrTooLong) || got != nil {
		t.Errorf("Clean(%d runes) = %#v, %v; want ErrTooLong and no result", MaxLen+1, got, err)
	}
}

func TestCleanRejectsControlCharacters(t *testing.T) {
	cases := map[string]string{
		"newline": "日\n记",
		"tab":     "日\t记",
		"u+2028":  "日\u2028记",
		"u+2029":  "日\u2029记",
	}
	for name, tag := range cases {
		if _, err := Clean([]string{tag}); !errors.Is(err, ErrInvalid) {
			t.Errorf("%s: Clean(%q) error = %v, want ErrInvalid", name, tag, err)
		}
	}
}

func TestSummaryCountsEachNoteOnce(t *testing.T) {
	got := Summary([][]string{{"a", "a"}, {"a", "b"}, {"b"}})
	want := []Count{{Tag: "a", Notes: 2}, {Tag: "b", Notes: 2}}
	if !slices.Equal(got, want) {
		t.Errorf("Summary() = %#v, want %#v", got, want)
	}
}

func TestSummarySortsByNotesThenFirstSeen(t *testing.T) {
	got := Summary([][]string{{"a"}, {"b", "b"}, {"a", "c"}})
	want := []Count{{Tag: "a", Notes: 2}, {Tag: "b", Notes: 1}, {Tag: "c", Notes: 1}}
	if !slices.Equal(got, want) {
		t.Errorf("Summary() = %#v, want %#v", got, want)
	}
}

func TestSummarySkipsEmptyTagsAndTrims(t *testing.T) {
	got := Summary([][]string{{"", " ", " 日记 ", "日记"}, {" 家里 "}})
	want := []Count{{Tag: "日记", Notes: 1}, {Tag: "家里", Notes: 1}}
	if !slices.Equal(got, want) {
		t.Errorf("Summary() = %#v, want %#v", got, want)
	}
}

func TestSummaryOfNothingIsANonNilEmptySlice(t *testing.T) {
	got := Summary(nil)
	if got == nil || len(got) != 0 {
		t.Errorf("Summary(nil) = %#v, want a non-nil empty slice", got)
	}
}

func TestSummaryKeepsTagsCleanWouldReject(t *testing.T) {
	long := strings.Repeat("字", MaxLen+1)
	got := Summary([][]string{{long}})
	want := []Count{{Tag: long, Notes: 1}}
	if !slices.Equal(got, want) {
		t.Errorf("Summary() = %#v, want the long tag counted", got)
	}
}
