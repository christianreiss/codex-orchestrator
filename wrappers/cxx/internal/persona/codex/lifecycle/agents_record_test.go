//go:build !windows

package lifecycle

import (
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/managedfile"
)

// The uninstall may delete AGENTS.md only with a record of what the fleet
// wrote, so every sync leaves one, also when the document did not change.
func TestSyncRecordsFleetInstructions(t *testing.T) {
	cfg, home := customHomeSyncHost(t, "")
	want := managedfile.Digest([]byte("# fleet agents\n"))
	for _, agents := range []string{`"# fleet agents\n"`, `{"status":"unchanged","sha256":"` + want + `"}`} {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			if r.URL.Path != "/sync/bootstrap" {
				_, _ = w.Write([]byte(`{"skills":[]}`))
				return
			}
			_, _ = w.Write([]byte(`{"status":"ok","agents":` + agents + `,"auth":{"status":"valid","verification_state":"verified","host":{"secure":true}}}`))
		}))
		cfg.Orchestrator.BaseURL = server.URL
		_ = os.Remove(agentsRecordPath(home))
		syncOnly(t, cfg)
		server.Close()
		if got, err := os.ReadFile(agentsRecordPath(home)); strings.TrimSpace(string(got)) != want {
			t.Fatalf("record after %s = %q, %v", agents, got, err)
		}
	}
}
