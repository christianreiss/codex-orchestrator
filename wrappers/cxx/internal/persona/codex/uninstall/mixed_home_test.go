package uninstall

import (
	"bytes"
	"context"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/managedfile"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/memoryrouting"
)

func write(t *testing.T, path, body string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
}

func uninstallOffline(t *testing.T) (string, error) {
	t.Helper()
	_, server := newTestClient(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/host/users" {
			_, _ = w.Write([]byte(`{"users":[]}`))
			return
		}
		w.WriteHeader(http.StatusBadGateway)
	})
	cfg := &config.Config{}
	cfg.Orchestrator.BaseURL, cfg.Orchestrator.APIKey = server.URL, "test"
	var out bytes.Buffer
	err := Run(context.Background(), cfg, &out, &out)
	return out.String(), err
}

// TestUninstallSeparatesFleetAndUserContent runs against a home both sides
// wrote to: the fleet's share goes, the user's share stays.
func TestUninstallSeparatesFleetAndUserContent(t *testing.T) {
	old := systemInstallWritable
	systemInstallWritable = func(string) bool { return false }
	t.Cleanup(func() { systemInstallWritable = old })
	for _, test := range []struct{ name, config, instructions, wantConfig string }{
		{
			name:       "user_content",
			config:     "model = \"fleet\"\n\n[mcp_servers.cdx]\ncommand = \"cxx\"\n[mcp_servers.cdx.env]\nCXX_MCP_BEARER = \"fleet-bearer\"\n\n[mcp_servers.mine]\ncommand = \"mine\"\n",
			wantConfig: "[mcp_servers.mine]\ncommand = \"mine\"", instructions: "# my own edit\n",
		},
		{
			name:         "fleet_content_only",
			config:       "model = \"fleet\"\n\n[mcp_servers.cdx]\ncommand = \"cxx\"\n[mcp_servers.cdx.env]\nCXX_MCP_BEARER = \"fleet-bearer\"\n",
			instructions: "# fleet\n",
		},
	} {
		t.Run(test.name, func(t *testing.T) {
			home := t.TempDir()
			t.Setenv("HOME", home)
			t.Setenv("XDG_CONFIG_HOME", filepath.Join(home, ".config"))
			t.Setenv("PATH", t.TempDir()) // Never probe host npm or sudo.
			native := filepath.Join(home, ".codex")
			t.Setenv("CODEX_HOME", native)

			write(t, filepath.Join(native, "auth.json"), "{}")
			write(t, filepath.Join(native, "config.toml"), test.config)
			write(t, filepath.Join(native, ".cxx-managed-mcp.json"), `{"version":1,"names":["cdx"]}`)
			write(t, filepath.Join(native, "AGENTS.md"), test.instructions)
			write(t, filepath.Join(native, ".cxx-managed-agents.sha256"), managedfile.Digest([]byte("# fleet\n"))+"\n")
			write(t, filepath.Join(native, "fleet.config.toml"), "model = \"fleet\"\n")
			write(t, filepath.Join(native, "mine.config.toml"), "model = \"mine\"\n")
			write(t, filepath.Join(native, ".cxx-managed-profiles.json"), `{"names":["fleet"]}`)
			write(t, filepath.Join(native, ".cxx-suspension-0123"), "suspended fleet-wide\n")
			write(t, filepath.Join(native, ".cxx-account-0123.json"), "{}")
			write(t, filepath.Join(native, ".cxx-account-0123.sessions", "1"), "{}")
			write(t, filepath.Join(native, "memories", "MEMORY.md"), "my notes\n")
			if _, err := memoryrouting.Apply("codex", native, &memoryrouting.Bundle{Enabled: true, Content: "fleet reminder"}, nil); err != nil {
				t.Fatal(err)
			}

			for _, run := range []string{"first", "second"} {
				if out, err := uninstallOffline(t); err != nil {
					t.Fatalf("%s uninstall: %v\n%s", run, err, out)
				}
				body, err := os.ReadFile(filepath.Join(native, "config.toml"))
				if test.wantConfig == "" && !os.IsNotExist(err) {
					t.Fatalf("%s: config.toml survived: %s", run, body)
				}
				if strings.Contains(string(body), "fleet") || !strings.Contains(string(body), test.wantConfig) {
					t.Fatalf("%s: config.toml = %s", run, body)
				}
				body, err = os.ReadFile(filepath.Join(native, "AGENTS.md"))
				if test.wantConfig == "" && !os.IsNotExist(err) {
					t.Fatalf("%s: fleet instructions survived: %s", run, body)
				}
				if test.wantConfig != "" && string(body) != test.instructions {
					t.Fatalf("%s: edited instructions = %q, %v", run, body, err)
				}
				if body, err := os.ReadFile(filepath.Join(native, "memories", "MEMORY.md")); string(body) != "my notes\n" {
					t.Fatalf("%s: memory = %q, %v", run, body, err)
				}
				if _, err := os.Stat(filepath.Join(native, "mine.config.toml")); err != nil {
					t.Fatalf("%s: user profile: %v", run, err)
				}
			}
			for _, name := range []string{"auth.json", "fleet.config.toml", ".cxx-*"} {
				if left, _ := filepath.Glob(filepath.Join(native, name)); len(left) != 0 {
					t.Errorf("left behind: %v", left)
				}
			}
		})
	}
}

// A file that cannot be read safely is reported, and the record that names the
// fleet's entries stays for the next attempt.
func TestUninstallReportsUnreadableConfig(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("PATH", t.TempDir())
	native := filepath.Join(home, ".codex")
	t.Setenv("CODEX_HOME", native)
	old := systemInstallWritable
	systemInstallWritable = func(string) bool { return false }
	t.Cleanup(func() { systemInstallWritable = old })
	write(t, filepath.Join(native, "config.toml"), "CXX_MCP_BEARER = \"fleet-bearer\n")
	write(t, filepath.Join(native, ".cxx-managed-mcp.json"), `{"version":1,"names":["cdx"]}`)
	out, err := uninstallOffline(t)
	if err == nil || !strings.Contains(out, "config.toml does not parse") || strings.Contains(out+err.Error(), "fleet-bearer") {
		t.Fatalf("err=%v output=%s", err, out)
	}
	if _, err := os.Stat(filepath.Join(native, ".cxx-managed-mcp.json")); err != nil {
		t.Fatal(err)
	}
}
