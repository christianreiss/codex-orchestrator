package lifecycle

import (
	"bytes"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/pelletier/go-toml"
)

const mergeServerText = `model = "gpt-6"

[mcp_servers.cdx]
command = "cxx"
args = ["communicator", "mcp", "codex"]

[mcp_servers.cdx.env]
CXX_MCP_BEARER = "new-bearer"

[mcp_servers.browseros]
url = "http://127.0.0.1:9000/mcp"

[[skills.config]]
name = "skill-creator"
enabled = false

[projects."/home/u"]
trust_level = "trusted"
`

const mergeLocalWithUser = mergeServerText + `
[projects."/home/u/work"]
trust_level = "trusted"

[mcp_servers.ressourcen]
command = "/usr/bin/dummy"
args = ["mcp", "--flag=\"x\"", "ünï"]
startup_timeout_sec = 10
tool_timeout_sec = 70.5
enabled = true

[mcp_servers.ressourcen.env]
"WITH.DOT" = "a\tb"
PLAIN = "v"

[mcp_servers."my.server"]
url = "http://127.0.0.1:1/mcp"
http_headers = { "X-Token" = "t" }
`

func parse(t *testing.T, b []byte) *toml.Tree {
	t.Helper()
	tree, err := toml.LoadBytes(b)
	if err != nil {
		t.Fatalf("parse: %v\n%s", err, b)
	}
	return tree
}

func TestMergeKeepsUserServers(t *testing.T) {
	res := mergeCodexConfig([]byte(mergeServerText), []byte(mergeLocalWithUser), []string{"browseros", "cdx"}, true)
	if res.Fallback != nil {
		t.Fatalf("fallback: %v", res.Fallback)
	}
	if !bytes.HasPrefix(res.Body, []byte(mergeServerText)) {
		t.Fatal("server text must be written byte for byte first")
	}
	if !reflect.DeepEqual(res.Kept, []string{"my.server", "ressourcen"}) {
		t.Fatalf("kept %v", res.Kept)
	}
	if !reflect.DeepEqual(res.Managed, []string{"browseros", "cdx"}) {
		t.Fatalf("managed %v", res.Managed)
	}
	out, local := parse(t, res.Body), parse(t, []byte(mergeLocalWithUser))
	for _, n := range []string{"ressourcen", "my.server"} {
		if !reflect.DeepEqual(subMap(out, n), subMap(local, n)) {
			t.Fatalf("%s differs:\n%v\n%v", n, subMap(out, n), subMap(local, n))
		}
	}
	// Only MCP servers are carried over; other Codex-written keys follow the fleet.
	if out.Has(`projects./home/u/work`) || bytes.Contains(res.Body, []byte(`/home/u/work`)) {
		t.Fatal("non-MCP local keys must not be carried over")
	}
}

func TestMergeIsIdempotent(t *testing.T) {
	first := mergeCodexConfig([]byte(mergeServerText), []byte(mergeLocalWithUser), []string{"browseros", "cdx"}, true)
	second := mergeCodexConfig([]byte(mergeServerText), first.Body, first.Managed, true)
	if !bytes.Equal(first.Body, second.Body) {
		t.Fatalf("second merge changed the file:\n%s\n---\n%s", first.Body, second.Body)
	}
}

func TestMergeManagedNeverCopiedFromLocal(t *testing.T) {
	local := strings.Replace(mergeLocalWithUser, "new-bearer", "OLD-BEARER", 1)
	local += "\n[mcp_servers.cdx.extra]\nleak = \"OLD-BEARER\"\n"
	res := mergeCodexConfig([]byte(mergeServerText), []byte(local), []string{"browseros", "cdx"}, true)
	if bytes.Contains(res.Body, []byte("OLD-BEARER")) {
		t.Fatalf("old managed credential survived the merge:\n%s", res.Body)
	}
	if !bytes.Contains(res.Body, []byte("new-bearer")) {
		t.Fatal("server credential missing")
	}
}

func TestMergeNameCollisionFleetWins(t *testing.T) {
	// A user server that later appears in the fleet list under the same name.
	server := mergeServerText + "\n[mcp_servers.ressourcen]\ncommand = \"/fleet/version\"\n"
	res := mergeCodexConfig([]byte(server), []byte(mergeLocalWithUser), []string{"browseros", "cdx"}, true)
	out := parse(t, res.Body)
	if got := out.GetPath([]string{"mcp_servers", "ressourcen", "command"}); got != "/fleet/version" {
		t.Fatalf("fleet must win, got %v", got)
	}
	if containsString(res.Kept, "ressourcen") {
		t.Fatal("colliding name must not be kept as user entry")
	}
}

func TestMergeDropsServerTheFleetRetired(t *testing.T) {
	// browseros was fleet-managed last sync and is now switched off for the host.
	server := strings.Replace(mergeServerText, "[mcp_servers.browseros]\nurl = \"http://127.0.0.1:9000/mcp\"\n", "", 1)
	res := mergeCodexConfig([]byte(server), []byte(mergeLocalWithUser), []string{"browseros", "cdx"}, true)
	if bytes.Contains(res.Body, []byte("browseros")) {
		t.Fatalf("retired fleet server must disappear:\n%s", res.Body)
	}
	if !reflect.DeepEqual(res.Dropped, []string{"browseros"}) {
		t.Fatalf("dropped %v", res.Dropped)
	}
	if !containsString(res.Kept, "ressourcen") {
		t.Fatal("user server lost")
	}
}

func TestMergeBootstrapAdoptsNothing(t *testing.T) {
	res := mergeCodexConfig([]byte(mergeServerText), []byte(mergeLocalWithUser), nil, false)
	if !bytes.Equal(res.Body, []byte(mergeServerText)) || res.Fallback != nil || len(res.Kept) != 0 {
		t.Fatalf("first sync must behave like the wholesale write: kept=%v fb=%v", res.Kept, res.Fallback)
	}
	if !reflect.DeepEqual(res.Managed, []string{"browseros", "cdx"}) {
		t.Fatal("bootstrap still records ownership")
	}
}

func TestMergeFallbacks(t *testing.T) {
	cases := map[string]struct {
		server, local string
		want          error
	}{
		"local unparseable":  {mergeServerText, mergeLocalWithUser + "\n[broken\n", errMergeLocalUnparseable},
		"server unparseable": {"[oops\n", mergeLocalWithUser, errMergeServerUnparseable},
		// Appending [mcp_servers.x] after an inline mcp_servers table is invalid TOML.
		"inline server table": {"mcp_servers = { cdx = { command = \"cxx\" } }\n", mergeLocalWithUser, errMergeVerify},
	}
	for name, c := range cases {
		t.Run(name, func(t *testing.T) {
			res := mergeCodexConfig([]byte(c.server), []byte(c.local), []string{"cdx"}, true)
			if !bytes.Equal(res.Body, []byte(c.server)) {
				t.Fatal("fallback must write the server text alone")
			}
			if res.Fallback == nil || !strings.Contains(res.Fallback.Error(), c.want.Error()) {
				t.Fatalf("fallback %v, want %v", res.Fallback, c.want)
			}
		})
	}
}

func TestMergeKeepsNothingWhenNoUserServers(t *testing.T) {
	res := mergeCodexConfig([]byte(mergeServerText), []byte(mergeServerText), []string{"browseros", "cdx"}, true)
	if !bytes.Equal(res.Body, []byte(mergeServerText)) || res.Fallback != nil {
		t.Fatal("no user servers: body must equal server text")
	}
}

func TestWriteMergedConfigAndDigest(t *testing.T) {
	home := t.TempDir()
	cfg := filepath.Join(home, "config.toml")
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	server := []byte(mergeServerText)

	// First sync after upgrade: wholesale, manifest created.
	if err := os.WriteFile(cfg, []byte(mergeLocalWithUser), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := writeMergedConfig(cfg, server, log); err != nil {
		t.Fatal(err)
	}
	if got, _ := os.ReadFile(cfg); !bytes.Equal(got, server) {
		t.Fatal("bootstrap must write server text")
	}
	if d := bundleConfigDigest(cfg); d != sha256Hex(server) {
		t.Fatal("digest must equal server digest after wholesale write")
	}

	// User adds a server (e.g. `codex mcp add`): next sync keeps it.
	if err := os.WriteFile(cfg, []byte(mergeLocalWithUser), 0o600); err != nil {
		t.Fatal(err)
	}
	if d := bundleConfigDigest(cfg); d == sha256Hex(server) {
		t.Fatal("a locally changed file must report its own digest so the server re-sends")
	}
	if err := writeMergedConfig(cfg, server, log); err != nil {
		t.Fatal(err)
	}
	got, _ := os.ReadFile(cfg)
	if !bytes.Contains(got, []byte("[mcp_servers.ressourcen]")) {
		t.Fatalf("user server lost:\n%s", got)
	}
	// Untouched merged file reports the server digest: bundle stays `unchanged`.
	if d := bundleConfigDigest(cfg); d != sha256Hex(server) {
		t.Fatalf("merged file must report the server digest, got %s", d)
	}
	if fi, _ := os.Stat(cfg); fi.Mode().Perm() != configTomlMode {
		t.Fatalf("mode %v", fi.Mode().Perm())
	}
	m, ok := loadMCPManifest(home)
	if !ok || !reflect.DeepEqual(m.Names, []string{"browseros", "cdx"}) {
		t.Fatalf("manifest %+v", m)
	}
}

func TestTrustLossRemovesOwnedMCPServers(t *testing.T) {
	for _, legacy := range []bool{false, true} {
		t.Run(map[bool]string{true: "legacy", false: "manifest"}[legacy], func(t *testing.T) {
			home := t.TempDir()
			t.Setenv("HOME", home)
			path := filepath.Join(home, "config.toml")
			if err := os.WriteFile(path, []byte(mergeLocalWithUser), 0600); err != nil {
				t.Fatal(err)
			}
			if !legacy {
				if err := saveMCPManifest(home, mcpManifest{Names: []string{"cdx", "browseros"}}); err != nil {
					t.Fatal(err)
				}
			}
			for i := 0; i < 2; i++ {
				if err := stripManagedContext(filepath.Join(home, "auth.json")); err != nil {
					t.Fatal(err)
				}
			}
			data, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			got := parse(t, data)
			if got.Has("mcp_servers.cdx") || bytes.Contains(data, []byte("new-bearer")) ||
				(!legacy && got.Has("mcp_servers.browseros")) {
				t.Fatal("fleet MCP entry survived explicit trust loss")
			}
			before := parse(t, []byte(mergeLocalWithUser))
			for _, name := range []string{"ressourcen", "my.server"} {
				if !reflect.DeepEqual(subMap(got, name), subMap(before, name)) {
					t.Errorf("local MCP entry %q changed", name)
				}
			}
			if got.Get("model") != before.Get("model") {
				t.Error("unrelated config changed")
			}
		})
	}
}

func TestTrustLossHonorsOwnershipOfHistoricalServerNames(t *testing.T) {
	for _, recorded := range []bool{false, true} {
		t.Run(map[bool]string{true: "recorded personal names", false: "legacy fleet names"}[recorded], func(t *testing.T) {
			home := t.TempDir()
			path := filepath.Join(home, "config.toml")
			const local = "[mcp_servers.cdx]\ncommand = 'tool-one'\n[mcp_servers.codex-orchestrator]\ncommand = 'tool-two'\n"
			if err := os.WriteFile(path, []byte(local), 0600); err != nil {
				t.Fatal(err)
			}
			if recorded {
				if err := saveMCPManifest(home, mcpManifest{}); err != nil {
					t.Fatal(err)
				}
			}
			if err := stripFleetMCP(home); err != nil {
				t.Fatal(err)
			}
			raw, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			got := parse(t, raw)
			for _, name := range []string{"cdx", "codex-orchestrator"} {
				if got.HasPath([]string{"mcp_servers", name}) != recorded {
					t.Errorf("incorrect ownership for %q", name)
				}
			}
		})
	}
}
