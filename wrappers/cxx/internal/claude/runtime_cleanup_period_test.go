package claude

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
)

// Claude Code's own cleanup (cleanupPeriodDays, 30 days by default) ignores
// cxx pins and fleet bindings. While fleet housekeeping runs, the overlay
// keeps it from firing.
func TestApplyRuntimeCleanupPeriodKeepsSessionsWhileHousekeepingRuns(t *testing.T) {
	overlay := filepath.Join(t.TempDir(), "settings-x.json")
	if err := os.WriteFile(overlay, []byte(`{"apiKeyHelper":"","cleanupPeriodDays":30,"env":{"DISABLE_AUTOUPDATER":"1"}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := applyRuntimeCleanupPeriod(overlay, true); err != nil {
		t.Fatal(err)
	}
	raw, _ := os.ReadFile(overlay)
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	if doc["cleanupPeriodDays"] != float64(3650) {
		t.Fatalf("cleanupPeriodDays = %v", doc["cleanupPeriodDays"])
	}
	if doc["apiKeyHelper"] != "" || doc["env"].(map[string]any)["DISABLE_AUTOUPDATER"] != "1" {
		t.Fatalf("overlay keys must stay: %v", doc)
	}
	info, err := os.Stat(overlay)
	if err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("overlay mode = %v, %v", info.Mode().Perm(), err)
	}
}

func TestApplyRuntimeCleanupPeriodLeavesClaudeCleanupWithoutHousekeeping(t *testing.T) {
	overlay := filepath.Join(t.TempDir(), "settings-x.json")
	const original = `{"env":{"DISABLE_AUTOUPDATER":"1"}}`
	if err := os.WriteFile(overlay, []byte(original), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := applyRuntimeCleanupPeriod(overlay, false); err != nil {
		t.Fatal(err)
	}
	if raw, _ := os.ReadFile(overlay); string(raw) != original {
		t.Fatalf("overlay changed while housekeeping is off: %s", raw)
	}
	if err := applyRuntimeCleanupPeriod("", false); err != nil {
		t.Fatalf("off needs no overlay: %v", err)
	}
	if err := applyRuntimeCleanupPeriod("", true); err == nil {
		t.Fatal("a missing overlay must be reported")
	}
}

func TestFleetCleansClaudeSessions(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	now := time.Date(2026, 12, 13, 12, 0, 0, 0, time.UTC)
	on := &config.SessionHousekeepingPolicy{Enabled: true, RetentionDays: 30}
	lastRun := func(at time.Time) {
		dir := filepath.Join(home, ".claude", ".cxx-housekeeping")
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
		raw, _ := json.Marshal(map[string]any{"last_run": at})
		if err := os.WriteFile(filepath.Join(dir, "state.json"), raw, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	for _, tc := range []struct {
		name string
		cfg  *config.Config
		last time.Time
		want bool
	}{
		{"no config", nil, now, false},
		{"no policy", &config.Config{}, now, false},
		{"policy off", &config.Config{SessionHousekeeping: &config.SessionHousekeepingPolicy{RetentionDays: 30}}, now, false},
		// Enabled is not "runs": until a run completes, Claude Code's own cleanup stays.
		{"never completed", &config.Config{SessionHousekeeping: on}, time.Time{}, false},
		{"completed recently", &config.Config{SessionHousekeeping: on}, now.Add(-36 * time.Hour), true},
		// Stalled for a week (macOS/BSD defer it while any Claude runs, a host without cron never runs it).
		{"stalled", &config.Config{SessionHousekeeping: on}, now.Add(-8 * 24 * time.Hour), false},
	} {
		_ = os.RemoveAll(filepath.Join(home, ".claude"))
		if !tc.last.IsZero() {
			lastRun(tc.last)
		}
		if got := fleetCleansSessions(tc.cfg, now); got != tc.want {
			t.Fatalf("%s: fleetCleansSessions = %v, want %v", tc.name, got, tc.want)
		}
	}
}
