package kimi

import (
	"bytes"
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	native "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/kimi"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/memoryrouting"
	orchestrator "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/codex/orchestrator"
)

// TestUninstallSeparatesFleetAndUserContent runs against a home both sides
// wrote to: the fleet's share goes, the user's share stays.
func TestUninstallSeparatesFleetAndUserContent(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/host/users" {
			_, _ = w.Write([]byte(`{"status":"ok","data":{"users":[]}}`))
			return
		}
		w.WriteHeader(http.StatusBadGateway)
	}))
	defer server.Close()
	client := &orchestrator.Client{BaseURL: server.URL, HTTP: server.Client()}
	for _, test := range []struct {
		name               string
		mixed, hasReminder bool
	}{{"user_content", true, true}, {"fleet_content_only", false, true}, {"without_reminder", false, false}} {
		t.Run(test.name, func(t *testing.T) {
			t.Setenv("HOME", t.TempDir())
			t.Setenv("XDG_RUNTIME_DIR", t.TempDir())
			home := filepath.Join(t.TempDir(), "native")
			t.Setenv("KIMI_CODE_HOME", home)
			write := func(name, body string) {
				t.Helper()
				if err := os.MkdirAll(filepath.Dir(filepath.Join(home, name)), 0o700); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(filepath.Join(home, name), []byte(body), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			read := func(name string) string {
				t.Helper()
				body, err := os.ReadFile(filepath.Join(home, name))
				if err != nil && !os.IsNotExist(err) {
					t.Fatal(err)
				}
				return string(body)
			}
			instructions := "# fleet\n"
			if test.mixed {
				instructions = "# my own edit\n"
				write("config.toml", "theme = \"mine\"\n\n[mcp_servers.mine]\ncommand = \"mine\"\n")
			}
			write("AGENTS.md", instructions)
			if err := native.SyncConfig(home, []byte("[mcp_servers.fleet]\nurl = \"https://fixture\"\nheaders = { Authorization = \"fleet-bearer\" }\n"), []string{"mcp_servers.fleet"}); err != nil {
				t.Fatal(err)
			}
			if test.mixed {
				// The user switched the fleet's server off. Its credential must go anyway.
				write("config.toml", strings.Replace(read("config.toml"), "url = ", "enabled = false\n    url = ", 1))
			}
			state, err := native.StateDir()
			if err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(state, "managed-agents.sha256"), []byte(sha("# fleet\n")), 0o600); err != nil {
				t.Fatal(err)
			}
			write(".cxx-account-0123.json", "{}")
			if test.hasReminder {
				if _, err := memoryrouting.Apply("kimi", home, &memoryrouting.Bundle{Enabled: true, Content: "fleet reminder"}, nil); err != nil {
					t.Fatal(err)
				}
			}

			for _, run := range []string{"first", "second"} {
				var out bytes.Buffer
				if err := uninstall(context.Background(), &config.Config{}, client, &out, &out); err != nil {
					t.Fatalf("%s uninstall: %v\n%s", run, err, out.String())
				}
				got := read("config.toml")
				if strings.Contains(got, "fleet") || test.mixed && (!strings.Contains(got, "theme") || !strings.Contains(got, "mcp_servers.mine")) || !test.mixed && got != "" {
					t.Fatalf("%s: config.toml = %s", run, got)
				}
				if got := read("AGENTS.md"); test.mixed && got != instructions || !test.mixed && got != "" {
					t.Fatalf("%s: AGENTS.md = %q", run, got)
				}
			}
			err = filepath.WalkDir(home, func(path string, entry os.DirEntry, err error) error {
				if err != nil || entry.IsDir() {
					return err
				}
				body, err := os.ReadFile(path)
				if strings.Contains(string(body), "fleet reminder") || strings.HasPrefix(entry.Name(), ".cxx-") {
					t.Errorf("left behind: %s", path)
				}
				return err
			})
			if err != nil {
				t.Fatal(err)
			}
			for _, name := range []string{"managed-keys.json", "managed-agents.sha256"} {
				if _, err := os.Stat(filepath.Join(state, name)); !os.IsNotExist(err) {
					t.Errorf("record %s survived: %v", name, err)
				}
			}
		})
	}
}
