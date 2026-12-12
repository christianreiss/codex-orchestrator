// Package configtest builds signed wrapper configurations for tests.
package configtest

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
)

// Key is an installation's signing key pair.
type Key struct {
	Public  ed25519.PublicKey
	private ed25519.PrivateKey
}

func NewKey(t testing.TB) Key {
	t.Helper()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	return Key{pub, priv}
}

// LinkerFlag makes a cxx build trust k.
func (k Key) LinkerFlag(t testing.TB) string {
	t.Helper()
	der, err := x509.MarshalPKIXPublicKey(k.Public)
	if err != nil {
		t.Fatal(err)
	}
	return "-X github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/signing.buildPublicKeyB64=" +
		base64.StdEncoding.EncodeToString(pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: der}))
}

// Config is a valid configuration of engine for tests to adjust.
func Config(engine, baseURL string) config.Config {
	return config.Config{
		SchemaVersion: config.SchemaVersion, Engine: engine, IssuedAt: "2026-01-01T00:00:00Z",
		Orchestrator: config.Orchestrator{BaseURL: baseURL, APIKey: "fixture-key", InstallationID: "fixture"},
		Host:         config.Host{ID: 1, FQDN: "host.fixture.test", Secure: true, EnginesList: []string{engine}},
		Wrapper:      config.Wrapper{Version: "1.0.0", BinaryURL: baseURL + "/cxx", BinarySHA256: strings.Repeat("a", 64)},
	}
}

func (k Key) sign(t testing.TB, cfg config.Config) (payload []byte, signature string) {
	t.Helper()
	payload, err := json.Marshal(cfg)
	if err != nil {
		t.Fatal(err)
	}
	return payload, base64.StdEncoding.EncodeToString(ed25519.Sign(k.private, payload))
}

// Signed returns cfg as if it had been verified by this binary.
func (k Key) Signed(t testing.TB, cfg config.Config) *config.Config {
	t.Helper()
	payload, signature := k.sign(t, cfg)
	signed, err := config.ParseSigned(payload, []byte(signature), k.Public, cfg.Engine)
	if err != nil {
		t.Fatal(err)
	}
	return signed
}

// Write stores cfg and its signature at path.
func (k Key) Write(t testing.TB, path string, cfg config.Config) {
	t.Helper()
	payload, signature := k.sign(t, cfg)
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	for name, body := range map[string][]byte{path: payload, path + ".sig": []byte(signature)} {
		if err := os.WriteFile(name, body, 0o600); err != nil {
			t.Fatal(err)
		}
	}
}

// Serve answers /wrapper/v2/config with cfg.
func (k Key) Serve(t testing.TB, w http.ResponseWriter, cfg config.Config) {
	t.Helper()
	payload, signature := k.sign(t, cfg)
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{"payload": json.RawMessage(payload), "signature": map[string]string{"value": signature}})
}
