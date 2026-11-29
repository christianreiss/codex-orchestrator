//go:build !windows

package launcherdoctor

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/terminalui"
)

func TestPersonaLinksRowNamesLinksAndFixCommands(t *testing.T) {
	dir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	cxx := filepath.Join(dir, "cxx")
	if err := os.WriteFile(cxx, []byte("combined"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("cxx", filepath.Join(dir, "cdx")); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", "")

	row, hints, ok := PersonaLinksRow(cxx, []string{"claude"})
	if !ok || row.Label != "Persona links" || row.Tone != terminalui.ToneWarn {
		t.Fatalf("row=%+v ok=%v", row, ok)
	}
	for _, want := range []string{"clx missing (claude is assigned)", "cdx stale (codex is no longer assigned)"} {
		if !strings.Contains(row.Value, want) {
			t.Fatalf("row value %q lacks %q", row.Value, want)
		}
	}
	if os.Geteuid() != 0 {
		if err := os.Chmod(dir, 0o555); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Chmod(dir, 0o755) })
		row, hints, _ = PersonaLinksRow(cxx, []string{"claude"})
		if !strings.Contains(row.Value, "not writable by this user") {
			t.Fatalf("row value %q does not flag the unwritable directory", row.Value)
		}
		want := "sudo rm " + filepath.Join(dir, "cdx") + " && sudo ln -s cxx " + filepath.Join(dir, "clx")
		if len(hints) != 1 || !strings.Contains(hints[0], want) {
			t.Fatalf("hints=%q want %q", hints, want)
		}
	} else if len(hints) != 1 || !strings.Contains(hints[0], "ln -s cxx "+filepath.Join(dir, "clx")) {
		t.Fatalf("hints=%q", hints)
	}

	if _, _, ok := PersonaLinksRow(cxx, []string{"codex"}); ok {
		t.Fatal("matching layout produced a row")
	}
}

func writeSignedConfig(t *testing.T, path, engine string, engines []string, issued, expires time.Time, priv ed25519.PrivateKey) {
	t.Helper()
	stamp := expires.UTC().Format(time.RFC3339)
	cfg := &config.Config{
		SchemaVersion: config.SchemaVersion,
		Engine:        engine,
		IssuedAt:      issued.UTC().Format(time.RFC3339),
		ExpiresAt:     &stamp,
		Orchestrator:  config.Orchestrator{BaseURL: "https://orchestrator.example.com", APIKey: "key-" + engine},
		Host:          config.Host{ID: 7, FQDN: "host.example.com", EnginesList: engines},
		Wrapper: config.Wrapper{
			Version:      "0.7.0",
			BinaryURL:    "https://orchestrator.example.com/cxx",
			BinarySHA256: strings.Repeat("a", 64),
		},
	}
	payload, err := json.Marshal(cfg)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, payload, 0o600); err != nil {
		t.Fatal(err)
	}
	sig := base64.StdEncoding.EncodeToString(ed25519.Sign(priv, payload))
	if err := os.WriteFile(path+".sig", []byte(sig), 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestLocalAssignedEnginesUsesNewestSignedConfig(t *testing.T) {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	paths := map[string]string{}
	for env, name := range map[string]string{"CDX_CONFIG_PATH": "cdx.json", "CLX_CONFIG_PATH": "clx.json", "CGX_CONFIG_PATH": "cgx.json", "CKX_CONFIG_PATH": "ckx.json"} {
		paths[name] = filepath.Join(dir, name)
		t.Setenv(env, paths[name])
	}
	if got := localAssignedEnginesWithKey(pub); got != nil {
		t.Fatalf("no config on disk: got %q, want unknown", got)
	}
	now := time.Now()
	// An older cdx config still claims codex; the newer clx config was
	// written after the engine change. The newest assignment wins.
	writeSignedConfig(t, paths["cdx.json"], "codex", []string{"codex"}, now.Add(-48*time.Hour), now.Add(24*time.Hour), priv)
	writeSignedConfig(t, paths["clx.json"], "claude", []string{"claude"}, now.Add(-time.Hour), now.Add(24*time.Hour), priv)
	if got := localAssignedEnginesWithKey(pub); !reflect.DeepEqual(got, []string{"claude"}) {
		t.Fatalf("got %q, want the newest config's engines", got)
	}
	// An expired config is still signed and still names the assignment.
	if err := os.Remove(paths["cdx.json"]); err != nil {
		t.Fatal(err)
	}
	writeSignedConfig(t, paths["clx.json"], "claude", []string{"claude", "grok"}, now.Add(-72*time.Hour), now.Add(-time.Hour), priv)
	if got := localAssignedEnginesWithKey(pub); !reflect.DeepEqual(got, []string{"claude", "grok"}) {
		t.Fatalf("expired config ignored: got %q", got)
	}
	// A config signed by another key proves nothing.
	_, forged, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	writeSignedConfig(t, paths["clx.json"], "claude", []string{"claude"}, now, now.Add(time.Hour), forged)
	if got := localAssignedEnginesWithKey(pub); got != nil {
		t.Fatalf("unverifiable config used: %q", got)
	}
}
