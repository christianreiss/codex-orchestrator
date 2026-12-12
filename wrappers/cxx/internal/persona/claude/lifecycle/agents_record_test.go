package lifecycle

import (
	"net/http"
	"os"
	"strings"
	"testing"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/managedfile"
)

// The uninstall may delete CLAUDE.md only with a record of what the fleet
// wrote, so every sync leaves one, also when the document did not change.
func TestSyncRecordsFleetInstructions(t *testing.T) {
	want := managedfile.Digest([]byte("# fleet agents\n"))
	for _, agents := range []string{`"# fleet agents\n"`, `{"status":"unchanged","sha256":"` + want + `"}`} {
		cfg, _ := engineSwitchHost(t, http.StatusOK, `{"status":"ok","skills":[],"agents":`+agents+`,"auth":{"status":"valid","verification_state":"verified","host":{"secure":true}}}`)
		if exit, err := runClaudeSyncOnly(t, cfg); exit != 0 || err != nil {
			t.Fatalf("sync = %d, %v", exit, err)
		}
		if got, err := os.ReadFile(agentsRecordPath()); strings.TrimSpace(string(got)) != want {
			t.Fatalf("record after %s = %q, %v", agents, got, err)
		}
	}
}
