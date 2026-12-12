package lifecycle

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/codex"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/managedfile"
)

func agentsRecordPath(home string) string { return filepath.Join(home, ".cxx-managed-agents.sha256") }

// RemoveManagedContent takes the fleet's content out of a Codex home for an
// uninstall and keeps what the user added. Each ownership record goes only
// after the content it names.
func RemoveManagedContent(home string) error {
	return errors.Join(
		stripManagedContext(filepath.Join(home, "auth.json")),
		removeFleetConfig(home),
		managedfile.RemoveUnchanged(filepath.Join(home, "AGENTS.md"), agentsRecordPath(home)),
	)
}

// removeFleetConfig keeps only the user's own MCP servers: the fleet writes
// every other key of config.toml. A file no sync ever wrote belongs to the user.
func removeFleetConfig(home string) error {
	path := filepath.Join(home, "config.toml")
	manifest, recorded := loadMCPManifest(home)
	if !recorded {
		return nil
	}
	local, err := os.ReadFile(path)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if err == nil {
		kept := mergeCodexConfig(nil, local, manifest.Names, true)
		if kept.Fallback != nil {
			// Parser diagnostics can quote a credential from the failing line.
			return errors.New("config.toml does not parse; fleet entries were left in it")
		}
		current, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		if !bytes.Equal(local, current) {
			return errors.New("config.toml changed during the uninstall; run it again")
		}
		if len(kept.Kept) == 0 {
			err = os.Remove(path)
		} else {
			// Without the fleet text the merge is a comment about cdx and the tables.
			_, tables, _ := bytes.Cut(kept.Body, []byte("\n["))
			err = atomicWrite(path, append([]byte("["), tables...), configTomlMode)
		}
		if err != nil {
			return err
		}
	}
	return os.Remove(filepath.Join(home, codex.MCPManifestFile))
}
