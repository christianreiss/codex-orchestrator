package app_test

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/configtest"
)

func TestDirectUpdateReportsTargetSource(t *testing.T) {
	const version = "0.9.192"
	root := t.TempDir()
	hostname, err := os.Hostname()
	if err != nil {
		t.Fatal(err)
	}
	key := configtest.NewKey(t)
	build := exec.Command("go", "build", "-o", filepath.Join(root, "cxx"), "-ldflags", "-X main.Version="+version+" "+key.LinkerFlag(t), "./cmd/cxx")
	build.Dir = "../.."
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatalf("build: %v: %s", err, out)
	}
	for engine, alias := range map[string]string{"codex": "cdx", "claude": "clx", "grok": "cgx", "kimi": "ckx"} {
		if err := os.Symlink("cxx", filepath.Join(root, alias)); err != nil {
			t.Fatal(err)
		}
		t.Run(alias, func(t *testing.T) {
			usesAuthTarget := engine == "codex" || engine == "claude"
			checks := []string{"denied"}
			if usesAuthTarget {
				// Only a freshly fetched signed configuration confirms the target.
				checks = append(checks, "no configuration", "confirmed")
			}
			for _, check := range checks {
				t.Run(check, func(t *testing.T) {
					live := check == "confirmed"
					home := t.TempDir()
					var lookups atomic.Int32
					var cfg config.Config
					server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
						if live && r.URL.Path == "/wrapper/v2/config" {
							key.Serve(t, w, cfg)
							return
						}
						if (usesAuthTarget && r.URL.Path == "/auth") || (!usesAuthTarget && r.URL.Path == "/cron/check") {
							if lookups.Add(1) == 1 && check != "denied" {
								fmt.Fprint(w, `{"status":"valid","versions":{}}`)
								return
							}
						}
						w.WriteHeader(http.StatusForbidden)
						fmt.Fprint(w, `{"status":"error","code":"ip_mismatch","message":"fixture IP mismatch"}`)
					}))
					defer server.Close()
					cfg = configtest.Config(engine, server.URL)
					cfg.Host.FQDN, cfg.Wrapper.Version = hostname, version
					cfgPath := filepath.Join(home, alias+".json")
					key.Write(t, cfgPath, cfg)
					ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
					defer cancel()
					cmd := exec.CommandContext(ctx, filepath.Join(root, alias), "--update")
					cmd.Env = []string{"HOME=" + home, "PATH=" + home, "TMPDIR=" + os.TempDir(), "CXX_LAYOUT_LOCK_DIR=" + os.Getenv("CXX_LAYOUT_LOCK_DIR"), "XDG_RUNTIME_DIR=" + home, strings.ToUpper(alias) + "_CONFIG_PATH=" + cfgPath, "NO_COLOR=1"}
					out, err := cmd.CombinedOutput()
					if ctx.Err() != nil || err == nil || lookups.Load() == 0 {
						t.Fatalf("expected a failed maintenance step with a target lookup: %v, lookups %d:\n%s", err, lookups.Load(), out)
					}
					output := string(out)
					if live != strings.Contains(output, version+" up to date") || (!live && usesAuthTarget && !strings.Contains(output, "live target unconfirmed")) {
						t.Errorf("incorrect wrapper freshness for live=%v:\n%s", live, output)
					}
				})
			}
		})
	}
}
