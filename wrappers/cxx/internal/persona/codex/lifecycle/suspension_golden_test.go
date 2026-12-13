package lifecycle

import (
	"bytes"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"testing"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/codex/orchestrator"
)

// The suspension golden pins the launch's suspension phase: which server
// answers count as drift, which answers prove the engine is on, how a
// recorded refusal survives an outage, and what the launch gate is told. It
// was written once before the phase moved into a shared package.

func TestSuspensionPhaseGolden(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("CODEX_HOME", filepath.Join(home, ".codex"))
	prev := requestMaintenanceNow
	var requested []string
	requestMaintenanceNow = func(engine, _ string) error { requested = append(requested, engine); return nil }
	t.Cleanup(func() { requestMaintenanceNow = prev })
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	engine := config.EngineCodex
	var out bytes.Buffer

	configs := map[string]*config.Config{
		"plain":     {Host: config.Host{EnginesList: []string{engine}}},
		"suspended": {Host: config.Host{EnginesList: []string{engine}, FleetDisabledEngines: []string{engine}}},
		"peer":      {Host: config.Host{EnginesList: []string{engine, config.EngineClaude}, FleetDisabledEngines: []string{config.EngineGrok}}},
	}
	answers := []struct {
		name string
		auth *orchestrator.AuthRetrieveResponse
	}{
		{"empty", &orchestrator.AuthRetrieveResponse{}},
		{"valid", &orchestrator.AuthRetrieveResponse{Status: "valid"}},
		{"Outdated", &orchestrator.AuthRetrieveResponse{Status: " Outdated "}},
		{"offline", &orchestrator.AuthRetrieveResponse{Status: "offline"}},
		{"suspended", &orchestrator.AuthRetrieveResponse{Status: orchestrator.AuthStatusSuspended}},
		{"disabled", &orchestrator.AuthRetrieveResponse{Status: orchestrator.AuthStatusDisabled}},
		{"same engines", &orchestrator.AuthRetrieveResponse{Status: "valid", Host: &orchestrator.HostInfo{EnginesList: []string{engine}}}},
		{"csv engines", &orchestrator.AuthRetrieveResponse{Status: "valid", Host: &orchestrator.HostInfo{Engines: "claude," + engine}}},
		{"fleet list", &orchestrator.AuthRetrieveResponse{Status: "valid", Host: &orchestrator.HostInfo{EnginesList: []string{engine}, FleetDisabledEngines: []string{config.EngineKimi}}}},
		{"empty fleet list", &orchestrator.AuthRetrieveResponse{Status: "missing", Host: &orchestrator.HostInfo{EnginesList: []string{engine}, FleetDisabledEngines: []string{}}}},
	}
	for _, cfgName := range []string{"plain", "suspended", "peer"} {
		for _, a := range answers {
			requested = nil
			reason := engineDriftReason(configs[cfgName], a.auth)
			forced := reconcileEngineDrift(configs[cfgName], a.auth, logger)
			fmt.Fprintf(&out, "drift cfg=%s answer=%s answered=%v reason=%q forced=%v requested=%v\n", cfgName, a.name, serverAnsweredForEngine(a.auth), reason, forced, requested)
		}
	}
	fmt.Fprintf(&out, "drift nil: %v %v\n", reconcileEngineDrift(nil, answers[1].auth, logger), reconcileEngineDrift(configs["plain"], nil, logger))

	identified := &config.Config{Host: config.Host{EnginesList: []string{engine}}}
	identified.Orchestrator.BaseURL = "https://fleet.invalid/"
	identified.Orchestrator.APIKey = "golden"
	decisions := []orchestrator.AuthDecision{
		{Allowed: true, Status: "valid", LocalUsable: true},
		{Allowed: true, Status: "offline", Reason: "api offline", LocalUsable: true},
		{Allowed: false, Status: "error", Reason: "boom", NeedsApprovalPoll: true},
		{Allowed: true, Status: "", LocalUsable: true},
		{Allowed: false, Status: "insecure", NeedsApprovalPoll: true},
		{Allowed: false, Status: "offline", VerificationFailed: true},
	}
	steps := []struct {
		name string
		auth *orchestrator.AuthRetrieveResponse
	}{
		{"nothing recorded", nil},
		{"refusal recorded", &orchestrator.AuthRetrieveResponse{Status: orchestrator.AuthStatusSuspended}},
		{"outage keeps it", &orchestrator.AuthRetrieveResponse{Status: "offline"}},
		{"positive answer clears it", &orchestrator.AuthRetrieveResponse{Status: "valid"}},
	}
	for _, step := range steps {
		err := recordSuspensionObservation(identified, step.auth)
		observed, oerr := observedSuspension(identified)
		fmt.Fprintf(&out, "observe %s: record=%v observed=%v err=%v\n", step.name, err, observed, oerr)
		for _, dec := range decisions {
			fmt.Fprintf(&out, "  gate %+v -> %+v\n", dec, applyLocalSuspension(identified, dec))
		}
	}
	for _, dec := range decisions {
		fmt.Fprintf(&out, "gate signed suspension %+v -> %+v\n", dec, applyLocalSuspension(configs["suspended"], dec))
	}
	entries, _ := filepath.Glob(filepath.Join(home, "*", "*", config.SuspensionFilePattern))
	more, _ := filepath.Glob(filepath.Join(home, "*", config.SuspensionFilePattern))
	fmt.Fprintf(&out, "markers left: %d\n", len(entries)+len(more))

	path := filepath.Join("testdata", "suspension.golden")
	if os.Getenv("CXX_WRITE_SUSPENSION_GOLDEN") == "1" {
		if err := os.MkdirAll("testdata", 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, out.Bytes(), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	want, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read golden: %v", err)
	}
	if !bytes.Equal(want, out.Bytes()) {
		t.Fatalf("suspension phase differs from %s:\n--- got ---\n%s", path, out.Bytes())
	}
}
