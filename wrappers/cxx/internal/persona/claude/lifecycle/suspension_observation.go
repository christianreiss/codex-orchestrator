package lifecycle

import (
	"os"
	"path/filepath"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/launchphase"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/claude/orchestrator"
)

func claudeStateDir() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(home, ".clx", "state"), nil
}

// recordSuspensionObservation keeps a fleet refusal independently of the signed
// config, which only background maintenance renews. A positive answer clears it.
func recordSuspensionObservation(cfg *config.Config, auth *orchestrator.AuthRetrieveResponse) error {
	return launchphase.RecordSuspensionObservation(suspensionCore{}, cfg, suspensionAnswer(auth))
}

func observedSuspension(cfg *config.Config) (bool, error) {
	return launchphase.ObservedSuspension(suspensionCore{}, cfg)
}
