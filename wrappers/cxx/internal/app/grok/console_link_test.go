package grok

import (
	"net/http"
	"strings"
	"testing"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/consolelink"
	orchestrator "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/codex/orchestrator"
)

// A launch card waiting for host approval links this host's console page; the
// console has no "Admin → Host Detail".
func TestInsecureApprovalResultLinksTheConsolePage(t *testing.T) {
	t.Cleanup(func() { consolelink.Set("", 0) })
	consolelink.Set("https://orchestrator.example.net", 7)
	in := startupFixture(t)
	in.AuthErr = &orchestrator.HTTPError{StatusCode: http.StatusLocked, Code: "insecure_pending"}
	ui := startupScreen(in)
	if !strings.Contains(ui.ResultLabel, "https://orchestrator.example.net/admin/hosts/7") || strings.Contains(ui.ResultLabel, "Host Detail") {
		t.Fatalf("result = %q", ui.ResultLabel)
	}
}
