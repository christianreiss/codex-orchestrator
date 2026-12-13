package selfupdate_test

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/configtest"
)

const (
	runningVersion = "0.9.900"
	signedVersion  = "0.9.901"
)

var aliases = map[string]string{"codex": "cdx", "claude": "clx", "grok": "cgx", "kimi": "ckx"}

// candidate is a stand-in for a new release. It answers the self-check and
// records how it was started, so no second wrapper runs in the test.
func candidate(version string, ok bool, record string) []byte {
	engines := make([]string, 0, len(aliases))
	for engine := range aliases {
		engines = append(engines, fmt.Sprintf(`{"engine":"%s","ok":%t,"error":"unknown config field"}`, engine, ok))
	}
	report := fmt.Sprintf(`{"ok":%t,"version":"%s","signing_key":true,"engines":[%s]}`, ok, version, strings.Join(engines, ","))
	return fmt.Appendf(nil, "#!/bin/sh\nif [ \"$1\" = self-check ]; then echo '%s'; exit 0; fi\necho \"$@\" >> '%s'\n", report, record)
}

func digest(body []byte) string {
	sum := sha256.Sum256(body)
	return hex.EncodeToString(sum[:])
}

type fleet struct {
	mu        sync.Mutex
	key       configtest.Key
	signed    func(engine string) config.Config
	offer     map[string]any
	binaries  map[string][]byte
	downloads []string
	checked   []string // wrapper versions that asked /cron/check
	reports   []string
	versions  []string // X-Wrapper-Version of every request
}

func (f *fleet) ServeHTTP(t *testing.T) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		defer f.mu.Unlock()
		if v := r.Header.Get("X-Wrapper-Version"); v != "" {
			f.versions = append(f.versions, v)
		}
		switch body, ok := f.binaries[r.URL.Path]; {
		case ok:
			f.downloads = append(f.downloads, r.URL.Path)
			_, _ = w.Write(body)
		case r.URL.Path == "/wrapper/v2/config" && f.signed != nil:
			f.key.Serve(t, w, f.signed(r.URL.Query().Get("engine")))
		case r.URL.Path == "/cron/check":
			var check struct {
				Version string `json:"wrapper_version"`
			}
			_ = json.NewDecoder(r.Body).Decode(&check)
			f.checked = append(f.checked, check.Version)
			if check.Version == f.offer["target_version"] {
				_, _ = w.Write([]byte(`{"action":"no_update"}`))
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"action": "no_update", "wrapper": f.offer})
		case r.URL.Path == "/auth":
			_ = json.NewEncoder(w).Encode(map[string]any{"status": "valid", "versions": map[string]any{
				"auto_update_enabled": true, "wrapper_version": f.offer["target_version"], "wrapper_url": f.offer["url"], "wrapper_sha256": f.offer["sha256"]}})
		case r.URL.Path == "/cron/report":
			var report struct {
				Version string `json:"wrapper_version"`
			}
			_ = json.NewDecoder(r.Body).Decode(&report)
			f.reports = append(f.reports, report.Version)
			_, _ = w.Write([]byte(`{"recorded":true}`))
		default:
			w.WriteHeader(http.StatusForbidden)
			_, _ = w.Write([]byte(`{"status":"error","code":"fixture","message":"not part of this fixture"}`))
		}
	}
}

// Every explicit update command runs as a real process. The server offers a
// release; only the one in the signed configuration may replace the binary.
func TestUpdateCommandsInstallOnlyTheSignedRelease(t *testing.T) {
	hostname, err := os.Hostname()
	if err != nil {
		t.Fatal(err)
	}
	key := configtest.NewKey(t)
	built := filepath.Join(t.TempDir(), "cxx")
	build := exec.Command("go", "build", "-o", built, "-ldflags", "-X main.Version="+runningVersion+" "+key.LinkerFlag(t), "./cmd/cxx")
	build.Dir = "../.."
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatalf("build: %v: %s", err, out)
	}
	original, err := os.ReadFile(built)
	if err != nil {
		t.Fatal(err)
	}

	const unsignedPath, signedPath = "/offered/cxx", "/signed/cxx"
	for _, tc := range []struct {
		name string
		// offered is the version and whether it carries the signed digest.
		version   string
		matching  bool
		selfCheck bool
		expired   bool
		offline   bool // the signed configuration cannot be renewed
		install   bool
		// cdx and clx take the release from the signed configuration and
		// ignore what the unsigned answer offers.
		personaInstall bool
		message        string
	}{
		{name: "signed release", version: signedVersion, matching: true, selfCheck: true, install: true, personaInstall: true},
		{name: "expired configuration", version: signedVersion, matching: true, selfCheck: true, expired: true, install: true, personaInstall: true},
		{name: "other digest", version: signedVersion, selfCheck: true, personaInstall: true, message: "does not name this release"},
		{name: "other version", version: "0.9.902", matching: true, selfCheck: true, personaInstall: true, message: "does not name this release"},
		{name: "configuration not renewed", version: signedVersion, matching: true, selfCheck: true, offline: true, message: "does not name this release, and it could not be renewed"},
		{name: "self-check fails", version: signedVersion, matching: true, message: "unknown config field"},
	} {
		for _, command := range [][]string{{"cxx", "update", "--minimal"}, {"cdx", "--update"}, {"clx", "--update"}, {"cgx", "update"}, {"ckx", "update"}} {
			t.Run(tc.name+"/"+command[0], func(t *testing.T) {
				engine, persona := "codex", false
				for name, alias := range aliases {
					if alias == command[0] {
						engine, persona = name, name == "codex" || name == "claude"
					}
				}
				home := t.TempDir()
				bin := filepath.Join(home, "bin")
				if err := os.Mkdir(bin, 0o755); err != nil {
					t.Fatal(err)
				}
				installed := filepath.Join(bin, "cxx")
				if err := os.WriteFile(installed, original, 0o755); err != nil {
					t.Fatal(err)
				}
				for _, alias := range aliases {
					if err := os.Symlink("cxx", filepath.Join(bin, alias)); err != nil {
						t.Fatal(err)
					}
				}
				started := filepath.Join(home, "started")
				signed, unsigned := candidate(signedVersion, tc.selfCheck, started), candidate(tc.version, true, started+".unsigned")
				f := &fleet{key: key, binaries: map[string][]byte{signedPath: signed, unsignedPath: unsigned}}
				server := httptest.NewServer(f.ServeHTTP(t))
				defer server.Close()
				sha := digest(unsigned)
				if tc.matching {
					sha = digest(signed)
				}
				f.offer = map[string]any{"action": "update", "target_version": tc.version, "sha256": sha, "url": server.URL + unsignedPath}
				base := func(engine, version string) config.Config {
					cfg := configtest.Config(engine, server.URL)
					cfg.Host.FQDN = hostname
					cfg.Wrapper = config.Wrapper{Version: version, AutoUpdate: true, BinaryURL: signedPath, BinarySHA256: digest(original)}
					return cfg
				}
				if !tc.offline {
					f.signed = func(engine string) config.Config {
						cfg := base(engine, signedVersion)
						cfg.Wrapper.BinarySHA256 = digest(signed)
						return cfg
					}
				}
				onDisk := base(engine, runningVersion)
				if tc.expired {
					past := "2026-01-02T00:00:00Z"
					onDisk.ExpiresAt = &past
				}
				path := filepath.Join(home, ".config", "codex-orchestrator", aliases[engine]+".json")
				key.Write(t, path, onDisk)

				// A missing native CLI would be installed from the internet.
				native := filepath.Join(home, "native")
				if err := os.WriteFile(native, []byte("#!/bin/sh\necho 'native 9.9.9'\n"), 0o755); err != nil {
					t.Fatal(err)
				}

				ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
				defer cancel()
				cmd := exec.CommandContext(ctx, filepath.Join(bin, command[0]), command[1:]...)
				cmd.Env = []string{"HOME=" + home, "PATH=" + bin, "TMPDIR=" + os.TempDir(), "CXX_LAYOUT_LOCK_DIR=" + os.Getenv("CXX_LAYOUT_LOCK_DIR"), "XDG_RUNTIME_DIR=" + home, "NO_COLOR=1", "CXX_CRON_COORDINATED=1",
					"CDX_CODEX_BIN=" + native, "CLX_CLAUDE_BIN=" + native, "CGX_GROK_BIN=" + native, "CKX_KIMI_BIN=" + native}
				out, runErr := cmd.CombinedOutput()
				if ctx.Err() != nil {
					t.Fatalf("timed out:\n%s", out)
				}

				now, err := os.ReadFile(installed)
				if err != nil {
					t.Fatal(err)
				}
				f.mu.Lock()
				defer f.mu.Unlock()
				for _, path := range f.downloads {
					if path == unsignedPath {
						t.Errorf("downloaded from the unsigned address:\n%s", out)
					}
				}
				install := tc.install || persona && tc.personaInstall
				if install {
					if digest(now) != digest(signed) {
						t.Fatalf("signed release not installed (%v):\n%s", runErr, out)
					}
					if _, err := os.Stat(started); err != nil {
						t.Fatalf("new binary was not started (%v):\n%s", runErr, out)
					}
					return
				}
				if digest(now) != digest(original) {
					t.Fatalf("binary was replaced:\n%s", out)
				}
				message := tc.message
				if tc.offline && command[0] == "cxx" {
					message = "assignment refresh failed" // stops one step earlier
				}
				// Without a fresh configuration cdx and clx have no newer release.
				if flat := strings.Join(strings.Fields(string(out)), " "); !(persona && tc.offline) && (runErr == nil || !strings.Contains(flat, message)) {
					t.Errorf("reason %q missing (%v):\n%s", message, runErr, out)
				}
			})
		}
	}
}
