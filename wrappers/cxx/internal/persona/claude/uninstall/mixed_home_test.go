package uninstall

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"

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

func read(t *testing.T, path string) string {
	t.Helper()
	body, err := os.ReadFile(path)
	if err != nil && !os.IsNotExist(err) {
		t.Fatal(err)
	}
	return string(body)
}

// TestUninstallSeparatesFleetAndUserContent runs against a home both sides
// wrote to: the fleet's share goes, the user's share stays.
func TestUninstallSeparatesFleetAndUserContent(t *testing.T) {
	for _, mixed := range []bool{true, false} {
		t.Run(map[bool]string{true: "user_content", false: "fleet_content_only"}[mixed], func(t *testing.T) {
			home := t.TempDir()
			t.Setenv("HOME", home)
			native, state := filepath.Join(home, ".claude"), filepath.Join(home, ".clx", "state")
			settings, servers, instructions := `{"model":"fleet","hooks":{"Stop":[{"hooks":[]}]}}`, `{"mcpServers":{"clx":{"headers":{"Authorization":"fleet-bearer"}}}}`, "# fleet\n"
			if mixed {
				settings = `{"model":"fleet","theme":"mine","hooks":{"Stop":[{"hooks":[]}]},"permissions":{"allow":["Fleet","Mine"]}}`
				servers = `{"numStartups":7,"mcpServers":{"clx":{"headers":{"Authorization":"fleet-bearer"}},"mine":{"command":"mine"}}}`
				instructions = "# my own edit\n"
			}
			write(t, filepath.Join(native, "settings.json"), settings)
			write(t, filepath.Join(home, ".claude.json"), servers)
			write(t, filepath.Join(native, "CLAUDE.md"), instructions)
			write(t, filepath.Join(native, ".credentials.json"), "{}")
			write(t, filepath.Join(native, ".cxx-account-0123.json"), "{}")
			write(t, filepath.Join(native, ".cxx-account-0123.sessions", "1"), "{}")
			write(t, filepath.Join(state, "managed-keys.json"), `{"version":1,"key_paths":["model","hooks","permissions.allow"],"permission_rules":{"allow":["Fleet"]}}`)
			write(t, filepath.Join(state, "managed-mcp.json"), `{"version":1,"names":["clx"]}`)
			write(t, filepath.Join(state, "managed-agents.sha256"), managedfile.Digest([]byte("# fleet\n"))+"\n")
			memory := filepath.Join(native, "projects", "-work", "memory", "MEMORY.md")
			write(t, memory, "my notes\n")
			t.Chdir(home)
			if _, err := memoryrouting.Apply("claude", native, &memoryrouting.Bundle{Enabled: true, Content: "fleet reminder"}, nil); err != nil {
				t.Fatal(err)
			}

			for _, run := range []string{"first", "second"} {
				var out bytes.Buffer
				if err := removeLocalState(home, &out, &out); err != nil {
					t.Fatalf("%s uninstall: %v\n%s", run, err, out.String())
				}
				gotSettings, gotServers := read(t, filepath.Join(native, "settings.json")), read(t, filepath.Join(home, ".claude.json"))
				if strings.Contains(strings.ToLower(gotSettings+gotServers), "fleet") || strings.Contains(gotSettings, "hooks") {
					t.Fatalf("%s: fleet content survived: %s %s", run, gotSettings, gotServers)
				}
				if mixed && (!strings.Contains(gotSettings, "theme") || !strings.Contains(gotSettings, "Mine") || !strings.Contains(gotServers, `"mine"`) || !strings.Contains(gotServers, "numStartups")) {
					t.Fatalf("%s: user content lost: %s %s", run, gotSettings, gotServers)
				}
				if !mixed && gotSettings != "" {
					t.Fatalf("%s: empty settings.json survived: %s", run, gotSettings)
				}
				if got := read(t, filepath.Join(native, "CLAUDE.md")); mixed && got != instructions || !mixed && got != "" {
					t.Fatalf("%s: CLAUDE.md = %q", run, got)
				}
				if got := read(t, memory); got != "my notes\n" {
					t.Fatalf("%s: memory = %q", run, got)
				}
			}
			for _, path := range []string{filepath.Join(home, ".clx"), filepath.Join(native, ".credentials.json"), filepath.Join(native, ".cxx-*")} {
				if left, _ := filepath.Glob(path); len(left) != 0 {
					t.Errorf("left behind: %v", left)
				}
			}
		})
	}
}

// Without the records nothing could tell the fleet's entries from the user's
// any more, so a failed cleanup keeps them.
func TestUninstallKeepsOwnershipRecordsAfterFailedCleanup(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	state := filepath.Join(home, ".clx", "state", "managed-mcp.json")
	write(t, state, `{"version":1,"names":["clx"]}`)
	write(t, filepath.Join(home, ".clx", "config", "settings.json"), "{}")
	write(t, filepath.Join(home, ".clx", "state", "claude-bin"), "/deleted/claude")
	write(t, filepath.Join(home, ".claude.json"), "{not json")
	var out bytes.Buffer
	if err := removeLocalState(home, &out, &out); err == nil || !strings.Contains(out.String(), ".claude.json") {
		t.Fatalf("err=%v output=%s", err, out.String())
	}
	if !strings.Contains(read(t, state), "clx") {
		t.Fatal("the ownership record is gone")
	}
	for _, name := range []string{"config", "state/claude-bin"} {
		if _, err := os.Stat(filepath.Join(home, ".clx", name)); !os.IsNotExist(err) {
			t.Fatalf("~/.clx/%s survived: %v", name, err)
		}
	}
}
