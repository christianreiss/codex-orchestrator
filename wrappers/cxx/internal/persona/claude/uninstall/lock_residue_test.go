package uninstall

import (
	"context"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
)

// The uninstall holds the auth maintenance lease while it removes ~/.clx. No
// lock or lease file it took may survive it, and ~/.clx must not come back
// (cxx 0.9.236 left ~/.clx/auth/auth.lock behind after "removed ~/.clx").
func TestRunLeavesNoAuthLockFilesBehind(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("XDG_CONFIG_HOME", filepath.Join(home, ".config"))
	t.Setenv("PATH", t.TempDir())
	write(t, filepath.Join(home, ".clx", "auth", "credentials.json"), "{}")
	write(t, filepath.Join(home, ".clx", "auth", "auth.lock"), "")
	write(t, filepath.Join(home, ".claude", ".credentials.json"), "{}")
	_, server := newTestClient(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/host/users" {
			_, _ = w.Write([]byte(`{"users":[]}`))
			return
		}
		w.WriteHeader(http.StatusConflict)
		_, _ = w.Write([]byte(`{"error":{"code":"communicator_outcome_unknown"}}`))
	})
	cfg := &config.Config{}
	cfg.Orchestrator.BaseURL = server.URL
	cfg.Orchestrator.APIKey = "test"
	if err := Run(context.Background(), cfg, io.Discard, io.Discard); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(home, ".clx")); !os.IsNotExist(err) {
		t.Errorf("~/.clx came back: %v", err)
	}
	entries, _ := os.ReadDir(filepath.Join(home, ".claude"))
	for _, entry := range entries {
		if strings.HasSuffix(entry.Name(), ".lock") {
			t.Errorf("lock file left behind: ~/.claude/%s", entry.Name())
		}
	}
}
