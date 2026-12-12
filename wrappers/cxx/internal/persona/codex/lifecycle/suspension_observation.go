package lifecycle

import (
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/codex"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/codex/orchestrator"
)

// recordSuspensionObservation keeps a fleet refusal independently of the signed
// config, which only background maintenance renews. A positive answer clears it.
func recordSuspensionObservation(cfg *config.Config, auth *orchestrator.AuthRetrieveResponse) error {
	if auth == nil {
		return nil
	}
	suspended := auth.Status == orchestrator.AuthStatusSuspended
	if !suspended && !serverAnsweredForEngine(auth) {
		return nil
	}
	dir, err := codex.CodexHome()
	if err != nil {
		return err
	}
	return config.RecordSuspension(cfg, dir, suspended)
}

func observedSuspension(cfg *config.Config) (bool, error) {
	dir, err := codex.CodexHome()
	if err != nil {
		return false, err
	}
	return config.SuspensionRecorded(cfg, dir)
}
