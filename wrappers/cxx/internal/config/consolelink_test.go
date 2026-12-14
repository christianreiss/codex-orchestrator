package config

import (
	"testing"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/consolelink"
)

// Loading the signed config records this host's console page, so approval and
// IP-binding messages can link the page instead of naming a path that does
// not exist.
func TestLoadRecordsTheHostConsolePage(t *testing.T) {
	t.Cleanup(func() { consolelink.Set("", 0) })
	consolelink.Set("", 0)
	cfgPath, pub := writeSignedFixture(t, t.TempDir(), validCfg())
	if _, err := Load(cfgPath, pub, false); err != nil {
		t.Fatalf("load: %v", err)
	}
	if got, want := consolelink.HostPage(), "https://orch.example.com/admin/hosts/42"; got != want {
		t.Fatalf("host page = %q, want %q", got, want)
	}
}
