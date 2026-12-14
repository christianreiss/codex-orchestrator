package kimi

import (
	"net/http"
	"strings"
	"testing"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/consolelink"
	orchestrator "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/codex/orchestrator"
)

// A launch card waiting for an access answer names, as its Needs-you item, this host's console page; the
// console has no "Admin → Host Detail".
func TestInsecureApprovalResultLinksTheConsolePage(t *testing.T) {
	t.Cleanup(func() { consolelink.Set("", 0) })
	consolelink.Set("https://orchestrator.example.net", 7)
	in := startupFixture(t)
	in.AuthErr = &orchestrator.HTTPError{StatusCode: http.StatusLocked, Code: "insecure_pending"}
	ui := startupScreen(in)
	if len(ui.NeedsYou) != 1 || !strings.Contains(ui.NeedsYou[0].Text, "https://orchestrator.example.net/admin/hosts/7") || strings.Contains(ui.NeedsYou[0].Text, "Host Detail") {
		t.Fatalf("needs you = %+v", ui.NeedsYou)
	}
}
