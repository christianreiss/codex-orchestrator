package selfupdate_test

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/configtest"
)

// recordTarget is the release the recordings offer. The API replay test
// (api/test/integration/host-api/cxx-recorded-exchanges.test.ts) serves it.
const (
	recordTarget   = "1.0.0"
	recordHostname = "host.fixture.test"
	recordPlatform = "linux-amd64"
)

// exchange is one request an installed release sent to an update endpoint,
// as it arrived, with the values of this run replaced by placeholders.
type exchange struct {
	Commands []string          `json:"commands"`
	Command  string            `json:"-"`
	Method   string            `json:"method"`
	URL      string            `json:"url"`
	Headers  map[string]string `json:"headers"`
	Body     json.RawMessage   `json:"body,omitempty"`
	// Status and the JSON answer the release acted on (none for the binary).
	Status       int             `json:"status"`
	ResponseJSON json.RawMessage `json:"response_json,omitempty"`
}

// The client half of the recorded exchanges: an installed release, built from
// its own source, updates itself through /cron/check, /wrapper/v2/config and
// the binary download, and every request it sends there is written to
// CXX_RECORD_OUT. Set CXX_RECORD_FROM_SOURCE to the wrappers/cxx directory of
// the release (git archive <commit> wrappers/cxx) and CXX_RECORD_FROM_VERSION
// to its version. Needs bubblewrap, like TestInstalledReleaseUpdatesToThisBuild.
func TestRecordReleaseUpdateExchanges(t *testing.T) {
	source, version, out := os.Getenv("CXX_RECORD_FROM_SOURCE"), os.Getenv("CXX_RECORD_FROM_VERSION"), os.Getenv("CXX_RECORD_OUT")
	if source == "" || version == "" || out == "" {
		t.Skip("CXX_RECORD_FROM_SOURCE, CXX_RECORD_FROM_VERSION and CXX_RECORD_OUT are not set")
	}
	sandbox, err := exec.LookPath("bwrap")
	if err != nil {
		t.Fatal(err)
	}
	key := configtest.NewKey(t)
	compile := func(dir, version string) []byte {
		t.Helper()
		bin := filepath.Join(t.TempDir(), "cxx")
		build := exec.Command("go", "build", "-o", bin, "-ldflags", "-X main.Version="+version+" "+key.LinkerFlag(t), "./cmd/cxx")
		build.Dir = dir
		build.Env = append(os.Environ(), "CGO_ENABLED=0")
		if raw, err := build.CombinedOutput(); err != nil {
			t.Fatalf("build %s: %v: %s", version, err, raw)
		}
		body, err := os.ReadFile(bin)
		if err != nil {
			t.Fatal(err)
		}
		return body
	}
	installed, next := compile(source, version), compile("../..", recordTarget)
	binPath := "/wrapper/v2/bin/cxx/" + recordPlatform + "/v" + recordTarget + "/cxx"

	var recorded []exchange
	for _, command := range [][]string{
		{"cxx", "update", "--minimal"},
		{"cdx", "cron", "run"}, {"clx", "cron", "run"}, {"cgx", "cron", "run"}, {"ckx", "cron", "run"},
	} {
		name := strings.Join(command, " ")
		home := t.TempDir()
		bin := filepath.Join(home, "bin")
		for _, dir := range []string{bin, filepath.Join(home, "run")} {
			if err := os.Mkdir(dir, 0o700); err != nil {
				t.Fatal(err)
			}
		}
		if err := os.WriteFile(filepath.Join(bin, "cxx"), installed, 0o755); err != nil {
			t.Fatal(err)
		}
		native := filepath.Join(home, "native")
		if err := os.WriteFile(native, []byte("#!/bin/sh\necho 'native 9.9.9'\n"), 0o755); err != nil {
			t.Fatal(err)
		}
		f := &fleet{key: key, binaries: map[string][]byte{binPath: next}}
		var (
			mu   sync.Mutex
			mine []exchange
			done bool // the release has fetched the new build; later requests are the new build's
		)
		inner := f.ServeHTTP(t)
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			raw, _ := io.ReadAll(r.Body)
			r.Body = io.NopCloser(bytes.NewReader(raw))
			rec := httptest.NewRecorder()
			inner(rec, r)
			for k, v := range rec.Header() {
				w.Header()[k] = v
			}
			w.WriteHeader(rec.Code)
			_, _ = w.Write(rec.Body.Bytes())
			path := r.URL.Path
			if path != "/cron/check" && path != "/wrapper/v2/config" && path != binPath {
				return
			}
			mu.Lock()
			defer mu.Unlock()
			if done {
				return
			}
			ex := exchange{Command: name, Method: r.Method, URL: r.URL.RequestURI(), Headers: map[string]string{}, Status: rec.Code}
			for k, v := range r.Header {
				ex.Headers[strings.ToLower(k)] = strings.Join(v, ", ")
			}
			if len(raw) > 0 {
				ex.Body = json.RawMessage(raw)
			}
			if path == binPath {
				done = rec.Code == http.StatusOK
			} else {
				ex.ResponseJSON = json.RawMessage(bytes.TrimSpace(rec.Body.Bytes()))
			}
			mine = append(mine, ex)
		}))
		f.offer = map[string]any{"action": "update", "target_version": recordTarget, "sha256": digest(next), "url": server.URL + binPath}
		configFor := func(engine, version string, body []byte) config.Config {
			cfg := configtest.Config(engine, server.URL)
			cfg.Host.FQDN, cfg.Host.EnginesList = recordHostname, []string{"codex", "claude", "grok", "kimi"}
			cfg.Wrapper = config.Wrapper{Version: version, AutoUpdate: true, BinaryURL: server.URL + binPath, BinarySHA256: digest(body)}
			return cfg
		}
		f.signed = func(engine string) config.Config { return configFor(engine, recordTarget, next) }
		for engine, alias := range aliases {
			if err := os.Symlink("cxx", filepath.Join(bin, alias)); err != nil {
				t.Fatal(err)
			}
			key.Write(t, filepath.Join(home, ".config", "codex-orchestrator", alias+".json"), configFor(engine, version, installed))
		}

		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
		args := []string{"--die-with-parent", "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--hostname", recordHostname, "--clearenv",
			"--ro-bind", "/usr", "/usr", "--symlink", "usr/bin", "/bin", "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64",
			"--ro-bind", "/etc/passwd", "/etc/passwd", "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", "--bind", home, home}
		for _, kv := range [][2]string{{"HOME", home}, {"PATH", bin}, {"XDG_RUNTIME_DIR", filepath.Join(home, "run")}, {"NO_COLOR", "1"}, {"CXX_CRON_COORDINATED", "1"},
			{"CDX_CODEX_BIN", native}, {"CLX_CLAUDE_BIN", native}, {"CGX_GROK_BIN", native}, {"CKX_KIMI_BIN", native}} {
			args = append(args, "--setenv", kv[0], kv[1])
		}
		args = append(append(args, filepath.Join(bin, command[0])), command[1:]...)
		output, runErr := exec.CommandContext(ctx, sandbox, args...).CombinedOutput()
		timedOut := ctx.Err() != nil
		cancel()
		server.Close()
		now, err := os.ReadFile(filepath.Join(bin, "cxx"))
		if err != nil {
			t.Fatal(err)
		}
		if timedOut || digest(now) != digest(next) {
			// Not every release has every command; only an update that
			// happened is evidence of what that release sends.
			t.Logf("%s %s did not update (%v, timed out %t):\n%s", version, name, runErr, timedOut, output)
			continue
		}
		base := strings.TrimPrefix(server.URL, "http://")
		for _, ex := range mine {
			recorded = merge(recorded, normalize(ex, server.URL, base, home, digest(next)))
		}
	}
	if len(recorded) == 0 {
		t.Fatalf("%s updated through no command", version)
	}
	body, err := json.MarshalIndent(map[string]any{
		"release": version, "target": recordTarget, "platform": recordPlatform, "binary_path": binPath, "exchanges": recorded,
	}, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(out, append(body, '\n'), 0o644); err != nil {
		t.Fatal(err)
	}
	commands := []string{}
	for _, ex := range recorded {
		for _, c := range ex.Commands {
			if !slices.Contains(commands, c) {
				commands = append(commands, c)
			}
		}
	}
	t.Logf("recorded %d exchanges of %s from %v", len(recorded), version, commands)
}

// merge adds ex to recorded, or its command to an identical request already there.
func merge(recorded []exchange, ex exchange) []exchange {
	same := func(a, b exchange) bool {
		ah, _ := json.Marshal(a.Headers)
		bh, _ := json.Marshal(b.Headers)
		return a.Method == b.Method && a.URL == b.URL && string(ah) == string(bh) && string(a.Body) == string(b.Body) && a.Status == b.Status
	}
	for i := range recorded {
		if same(recorded[i], ex) {
			if !slices.Contains(recorded[i].Commands, ex.Command) {
				recorded[i].Commands = append(recorded[i].Commands, ex.Command)
			}
			return recorded
		}
	}
	ex.Commands = []string{ex.Command}
	return append(recorded, ex)
}

// normalize replaces the values of this run (address, API key, home, digest of
// the offered build) with the placeholders the replay fills in.
func normalize(ex exchange, url, hostPort, home, sha string) exchange {
	fix := func(s string) string {
		s = strings.ReplaceAll(s, url, "{{base}}")
		s = strings.ReplaceAll(s, hostPort, "{{host}}")
		s = strings.ReplaceAll(s, home, "{{home}}")
		s = strings.ReplaceAll(s, sha, "{{sha256}}")
		return strings.ReplaceAll(s, "fixture-key", "{{api_key}}")
	}
	ex.URL = fix(ex.URL)
	for k, v := range ex.Headers {
		ex.Headers[k] = fix(v)
	}
	if ex.Body != nil {
		ex.Body = json.RawMessage(fix(string(ex.Body)))
	}
	if ex.ResponseJSON != nil {
		var envelope map[string]any
		// A signature differs per run and key; the replay checks its own.
		if json.Unmarshal(ex.ResponseJSON, &envelope) == nil && envelope["signature"] != nil {
			envelope["signature"] = map[string]string{"value": "{{signature}}"}
			ex.ResponseJSON, _ = json.Marshal(envelope)
		}
		ex.ResponseJSON = json.RawMessage(fix(string(ex.ResponseJSON)))
	}
	return ex
}
