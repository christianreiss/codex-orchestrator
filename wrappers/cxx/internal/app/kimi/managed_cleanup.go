package kimi

import (
	"errors"
	"path/filepath"

	native "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/kimi"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/managedfile"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/memoryrouting"
)

// Strip only recorded fleet ownership; preserve authored/user-edited content.
func stripManagedContent(home string) error {
	_, result := memoryrouting.Apply("kimi", home, &memoryrouting.Bundle{Enabled: false}, nil)
	store, err := native.Skills()
	if err == nil {
		err = store.Strip()
	}
	result = errors.Join(result, err)
	result = errors.Join(result, native.SyncConfig(home, nil, []string{}))
	state, err := native.StateDir()
	if err != nil {
		return errors.Join(result, err)
	}
	return errors.Join(result, managedfile.RemoveUnchanged(filepath.Join(home, "AGENTS.md"), filepath.Join(state, "managed-agents.sha256")))
}
