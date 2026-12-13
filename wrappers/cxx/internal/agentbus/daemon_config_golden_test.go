package agentbus

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// Which config the host daemon unit pins for each engine name when the
// loaded config lies outside the daemon account's home.
func TestDaemonAccountConfigPathGolden(t *testing.T) {
	home := t.TempDir()
	dir := filepath.Join(home, ".config", "codex-orchestrator")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"cdx.json", "clx.json", "cgx.json", "ckx.json"} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte("{}"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	var b strings.Builder
	for _, name := range []string{"codex", "claude", "grok", "kimi", "", "Codex", "other"} {
		path, ok := daemonAccountConfigPath("/root/.config/codex-orchestrator/x.json", name, home)
		fmt.Fprintf(&b, "%q: %t %s\n", name, ok, strings.ReplaceAll(path, home, "$HOME"))
	}
	assertEngineFactsGolden(t, "daemon_config.golden", b.String())
}
