package launchphase

import (
	"errors"
	"io"
	"log/slog"
	"testing"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/wire"
)

type fakeCore struct {
	engine, dir string
	dirErr      error
	requested   []string
}

func (f *fakeCore) Engine() string            { return f.engine }
func (f *fakeCore) StateDir() (string, error) { return f.dir, f.dirErr }
func (f *fakeCore) RequestMaintenanceNow(engine, _ string) error {
	f.requested = append(f.requested, engine)
	return nil
}

func TestSuspensionPhaseForBothEngines(t *testing.T) {
	for _, engine := range []string{config.EngineClaude, config.EngineCodex} {
		t.Run(engine, func(t *testing.T) {
			core := &fakeCore{engine: engine, dir: t.TempDir()}
			cfg := &config.Config{Host: config.Host{EnginesList: []string{engine}}}
			cfg.Orchestrator.BaseURL = "https://fleet.invalid/"
			cfg.Orchestrator.APIKey = "test"
			if suspend, _ := LocalSuspension(core, cfg, "offline"); suspend {
				t.Fatal("outage suspended without a recorded refusal")
			}
			if err := RecordSuspensionObservation(core, cfg, &Answer{Status: wire.AuthStatusSuspended}); err != nil {
				t.Fatal(err)
			}
			if suspend, reason := LocalSuspension(core, cfg, " Offline "); !suspend || reason != config.FleetDisabledMessage(engine) {
				t.Fatalf("recorded refusal lost in an outage: %v %q", suspend, reason)
			}
			if suspend, _ := LocalSuspension(core, cfg, "valid"); suspend {
				t.Fatal("a positive answer was overridden")
			}
			if err := RecordSuspensionObservation(core, cfg, &Answer{Status: "valid"}); err != nil {
				t.Fatal(err)
			}
			if observed, err := ObservedSuspension(core, cfg); observed || err != nil {
				t.Fatalf("positive answer kept the refusal: %v %v", observed, err)
			}
			if !ReconcileEngineDrift(core, cfg, &Answer{Status: wire.AuthStatusDisabled}, slog.New(slog.NewTextHandler(io.Discard, nil))) || len(core.requested) != 1 || core.requested[0] != engine {
				t.Fatalf("drift requested %v", core.requested)
			}
			core.dirErr = errors.New("no home")
			if suspend, reason := LocalSuspension(core, cfg, "error"); !suspend || reason != "Cannot read fleet suspension observation: no home" {
				t.Fatalf("unreadable observation: %v %q", suspend, reason)
			}
		})
	}
}
