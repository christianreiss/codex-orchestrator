package housekeeping

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestSkippedRunsAreCountedAndReportedDaily(t *testing.T) {
	root := t.TempDir()
	_ = fileAt(t, root, "sessions/x/rollout-date-"+idOld+".jsonl", 40)
	f := testServer()
	o := opts(root, "codex", f)
	busy := true
	o.Busy = func(string) (bool, error) { return busy, nil }
	start := time.Now().Add(-10 * 24 * time.Hour).Truncate(time.Second)
	_ = writeJSON(filepath.Join(root, ".cxx-housekeeping/state.json"), map[string]any{"last_run": start})
	now := time.Now()
	tick := func(after time.Duration) Result {
		t.Helper()
		o.Now = now.Add(after)
		r, err := Run(context.Background(), o)
		if err != nil {
			t.Fatal(err)
		}
		return r
	}
	r := tick(0)
	if r.Outcome != "skipped" || r.SkippedSince != start.UTC().Format(time.RFC3339) || f.reports != 1 || f.reported[0].SkippedSince != r.SkippedSince || f.reported[0].Reason != "native_process_active" {
		t.Fatalf("%+v %+v", r, f.reported)
	}
	var line strings.Builder
	render(&line, r)
	if !strings.Contains(line.String(), "no completed run since "+start.UTC().Format(time.DateOnly)) {
		t.Fatal(line.String())
	}
	tick(time.Hour)
	if f.reports != 1 {
		t.Fatal("every tick reports")
	}
	_ = fileAt(t, root, "state_999.sqlite", 1) // another reason
	tick(2 * time.Hour)
	if f.reports != 2 || f.reported[1].Reason != "unsupported_native_database" {
		t.Fatalf("%+v", f.reported)
	}
	tick(27 * time.Hour)
	if f.reports != 3 {
		t.Fatal("not repeated after a day")
	}
	o.DryRun = true
	if r = tick(28 * time.Hour); r.SkippedSince == "" || f.reports != 3 {
		t.Fatalf("status hides the skips: %+v", r)
	}
	o.DryRun, busy = false, false
	_ = os.Remove(filepath.Join(root, "state_999.sqlite"))
	if r = tick(29 * time.Hour); r.Outcome != "completed" || r.SkippedSince != "" || f.reported[3].SkippedSince != "" {
		t.Fatalf("%+v", r)
	}
	exists(t, filepath.Join(root, ".cxx-housekeeping/skips.json"), false)
}

func TestHeldNamesWhatKeepsTheSpace(t *testing.T) {
	now := time.Now()
	day := 24 * time.Hour
	s := []session{
		{ID: "a", Bytes: 5, Modified: now.Add(-40 * day), Protected: true, Reason: "fleet_bound"},
		{ID: "b", Bytes: 7, Modified: now.Add(-8 * day), Protected: true, Reason: "fleet_bound"},
		{ID: "c", Bytes: 3, Modified: now.Add(-1 * day)},
		{ID: "d", Bytes: 2, Modified: now.Add(-9 * day)},
		{ID: "e", Bytes: 99, Modified: now.Add(-50 * day)},
	}
	got := holds(s, s[4:], testServer().p.Policy, now)
	want := []Hold{{"fleet_bound", 2, 12}, {"younger_than_minimum_age", 1, 3}, {"within_policy", 1, 2}}
	if len(got) != len(want) || got[0] != want[0] || got[1] != want[1] || got[2] != want[2] {
		t.Fatalf("%+v", got)
	}
}
