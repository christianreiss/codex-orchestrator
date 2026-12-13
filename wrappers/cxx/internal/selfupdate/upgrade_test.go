package selfupdate_test

import (
	"context"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/configtest"
)

// An installed older release updates itself with its own code, so only that code
// can show that it still reaches this build. Set CXX_UPGRADE_FROM_SOURCE to the
// wrappers/cxx directory of the release (git archive <commit> wrappers/cxx) and
// CXX_UPGRADE_FROM_VERSION to its version. The run needs bubblewrap: it keeps
// the crontab, services and sudo of this machine out of reach.
func TestInstalledReleaseUpdatesToThisBuild(t *testing.T) {
	source, version := os.Getenv("CXX_UPGRADE_FROM_SOURCE"), os.Getenv("CXX_UPGRADE_FROM_VERSION")
	if source == "" || version == "" {
		t.Skip("CXX_UPGRADE_FROM_SOURCE and CXX_UPGRADE_FROM_VERSION are not set")
	}
	sandbox, err := exec.LookPath("bwrap")
	if err != nil {
		t.Fatal(err)
	}
	hostname, err := os.Hostname()
	if err != nil {
		t.Fatal(err)
	}
	key := configtest.NewKey(t)
	compile := func(dir, version string) []byte {
		t.Helper()
		out := filepath.Join(t.TempDir(), "cxx")
		build := exec.Command("go", "build", "-o", out, "-ldflags", "-X main.Version="+version+" "+key.LinkerFlag(t), "./cmd/cxx")
		build.Dir = dir
		build.Env = append(os.Environ(), "CGO_ENABLED=0")
		if raw, err := build.CombinedOutput(); err != nil {
			t.Fatalf("build %s: %v: %s", version, err, raw)
		}
		body, err := os.ReadFile(out)
		if err != nil {
			t.Fatal(err)
		}
		return body
	}
	installed, next := compile(source, version), compile("../..", runningVersion)

	for _, command := range [][]string{
		{"cxx", "update", "--minimal"}, {"cxx", "cron", "run"},
		{"cdx", "--update"}, {"clx", "--update"}, {"cgx", "update"}, {"ckx", "update"},
		{"cdx", "cron", "run"}, {"clx", "cron", "run"}, {"cgx", "cron", "run"}, {"ckx", "cron", "run"},
		// A launch on a configuration older than a day repairs the wrapper
		// before it starts (launchupdate).
		{"cdx", "--execute", "hello"}, {"clx", "--execute", "hello"}, {"cgx", "--execute", "hello"}, {"ckx", "--execute", "hello"},
	} {
		t.Run(strings.Join(command, "_"), func(t *testing.T) {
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
			f := &fleet{key: key, binaries: map[string][]byte{"/release": next}}
			server := httptest.NewServer(f.ServeHTTP(t))
			defer server.Close()
			f.offer = map[string]any{"action": "update", "target_version": runningVersion, "sha256": digest(next), "url": server.URL + "/release"}
			configFor := func(engine, version string, body []byte) config.Config {
				cfg := configtest.Config(engine, server.URL)
				cfg.Host.FQDN, cfg.Host.EnginesList = hostname, []string{"codex", "claude", "grok", "kimi"}
				cfg.Wrapper = config.Wrapper{Version: version, AutoUpdate: true, BinaryURL: server.URL + "/release", BinarySHA256: digest(body)}
				return cfg
			}
			f.signed = func(engine string) config.Config { return configFor(engine, runningVersion, next) }
			for engine, alias := range aliases {
				if err := os.Symlink("cxx", filepath.Join(bin, alias)); err != nil {
					t.Fatal(err)
				}
				key.Write(t, filepath.Join(home, ".config", "codex-orchestrator", alias+".json"), configFor(engine, version, installed))
			}

			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
			defer cancel()
			args := []string{"--die-with-parent", "--unshare-pid", "--unshare-ipc", "--clearenv",
				"--ro-bind", "/usr", "/usr", "--symlink", "usr/bin", "/bin", "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64",
				"--ro-bind", "/etc/passwd", "/etc/passwd", "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", "--bind", home, home}
			for _, kv := range [][2]string{{"HOME", home}, {"PATH", bin}, {"XDG_RUNTIME_DIR", filepath.Join(home, "run")}, {"NO_COLOR", "1"}, {"CXX_CRON_COORDINATED", "1"},
				{"CDX_CODEX_BIN", native}, {"CLX_CLAUDE_BIN", native}, {"CGX_GROK_BIN", native}, {"CKX_KIMI_BIN", native}} {
				args = append(args, "--setenv", kv[0], kv[1])
			}
			args = append(append(args, filepath.Join(bin, command[0])), command[1:]...)
			out, runErr := exec.CommandContext(ctx, sandbox, args...).CombinedOutput()
			if ctx.Err() != nil {
				t.Fatalf("timed out:\n%s", out)
			}
			now, err := os.ReadFile(filepath.Join(bin, "cxx"))
			if err != nil {
				t.Fatal(err)
			}
			if digest(now) != digest(next) {
				t.Fatalf("%s did not install %s (%v):\n%s", version, runningVersion, runErr, out)
			}
			f.mu.Lock()
			defer f.mu.Unlock()
			// The new build ran afterwards and asked the server as itself. A
			// launch continues with its own requests, not a check or report.
			if !slices.Contains(f.checked, runningVersion) && !slices.Contains(f.reports, runningVersion) &&
				(command[1] != "--execute" || !slices.Contains(f.versions, runningVersion)) {
				t.Fatalf("the new build did not take over: checks=%v reports=%v versions=%v (%v)\n%s", f.checked, f.reports, slices.Compact(f.versions), runErr, out)
			}
			t.Logf("checks=%v reports=%v exit=%v\n%s", f.checked, f.reports, runErr, out)
		})
	}
}
