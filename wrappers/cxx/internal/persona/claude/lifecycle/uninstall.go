package lifecycle

import (
	"errors"
	"log/slog"
	"os"
	"path/filepath"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/managedfile"
)

func agentsRecordPath() string {
	home, _ := os.UserHomeDir()
	return filepath.Join(home, ".clx", "state", "managed-agents.sha256")
}

// RemoveManagedContent takes the fleet's content out of ~/.claude and
// ~/.claude.json for an uninstall and keeps what the user added. It needs the
// ownership records in ~/.clx/state, so those may go only after it succeeded.
func RemoveManagedContent(logger *slog.Logger) error {
	return errors.Join(
		stripMemoryRouting(settingsPath()),
		stripManagedSettings(logger),
		managedfile.RemoveIfEmpty(settingsPath()),
		managedfile.RemoveUnchanged(agentsPath(), agentsRecordPath()),
	)
}
