package claude

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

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
	for _, tc := range []struct {
		cfg  *config.Config
		want bool
	}{
		{nil, false},
		{&config.Config{}, false},
		{&config.Config{SessionHousekeeping: &config.SessionHousekeepingPolicy{Enabled: false, RetentionDays: 30}}, false},
		{&config.Config{SessionHousekeeping: &config.SessionHousekeepingPolicy{Enabled: true, RetentionDays: 30}}, true},
	} {
		if got := fleetCleansSessions(tc.cfg); got != tc.want {
			t.Fatalf("fleetCleansSessions(%+v) = %v, want %v", tc.cfg, got, tc.want)
		}
	}
}
