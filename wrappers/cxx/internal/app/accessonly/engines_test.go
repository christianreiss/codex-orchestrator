package accessonly_test

import (
	"bytes"
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/app/accessonly"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/app/grok"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/app/kimi"
	orchestrator "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/codex/orchestrator"
)

// Each moved slice runs once per access-only engine with that engine's own
// core, so a slice that drifts for one engine fails here by name.
var engines = []struct {
	name, wrapper, label, homeEnv string
	core                          accessonly.Engine
	resume                        []string
}{
	{"grok", "cgx", "Grok", "GROK_HOME", grok.AccessCore(), []string{"--resume"}},
	{"kimi", "ckx", "Kimi", "KIMI_CODE_HOME", kimi.AccessCore(), []string{"-S"}},
}

// isolate gives an engine a throwaway home, native home and runtime dir.
func isolate(t *testing.T, homeEnv string) (home, native string) {
	t.Helper()
	home = t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("XDG_CONFIG_HOME", "")
	t.Setenv("XDG_RUNTIME_DIR", t.TempDir())
	native = filepath.Join(home, "native")
	t.Setenv(homeEnv, native)
	return home, native
}

func TestEnginesParse(t *testing.T) {
	for _, e := range engines {
		t.Run(e.name, func(t *testing.T) {
			home := t.TempDir()
			t.Setenv("HOME", home)
			t.Setenv("XDG_CONFIG_HOME", "")
			defaultPath := filepath.Join(home, ".config", "codex-orchestrator", e.wrapper+".json")
			for _, tc := range []struct {
				argv []string
				want accessonly.Options
				err  string
			}{
				{nil, accessonly.Options{ConfigPath: defaultPath, Command: "run"}, ""},
				{[]string{"resume", "abc", "--quota-choice-reset"}, accessonly.Options{ConfigPath: defaultPath, Command: "run", QuotaChoiceReset: true, Args: append(append([]string{}, e.resume...), "abc")}, ""},
				{[]string{"-4", "--config", "/c", "status", "--minimal", "x"}, accessonly.Options{ConfigPath: "/c", Command: "status", IPv4: true, Minimal: true, SkipBoot: true, Args: []string{"x"}}, ""},
				{[]string{"--execute"}, accessonly.Options{ConfigPath: defaultPath, Command: "run"}, "--execute requires a prompt"},
				{[]string{"--uninstall", "--yes"}, accessonly.Options{ConfigPath: defaultPath, Command: "uninstall", Args: []string{"--yes"}}, ""},
			} {
				got, err := accessonly.Parse(e.core, tc.argv)
				if (err == nil) != (tc.err == "") || (err != nil && err.Error() != tc.err) {
					t.Fatalf("%q: err %v, want %q", tc.argv, err, tc.err)
				}
				if !reflect.DeepEqual(got, tc.want) {
					t.Fatalf("%q:\n got %+v\nwant %+v", tc.argv, got, tc.want)
				}
			}
		})
	}
}

func TestEnginesRefusal(t *testing.T) {
	for _, e := range engines {
		t.Run(e.name, func(t *testing.T) {
			t.Setenv("HOME", t.TempDir())
			install := e.core.InstallRefusal()
			for _, tc := range []struct {
				argv []string
				want string
			}{
				{[]string{"update"}, install},
				{[]string{"upgrade", "--force"}, install},
				{[]string{"update", "--help"}, ""},
				{[]string{"--version", "update"}, ""},
				{[]string{"--oauth"}, fmt.Sprintf(e.core.AuthRefusal(), "--oauth")},
				{[]string{"--", "update"}, ""},
				{[]string{"fix", "it"}, ""},
			} {
				if got := accessonly.Refusal(e.core, tc.argv); got != tc.want {
					t.Fatalf("%q: refusal %q, want %q", tc.argv, got, tc.want)
				}
			}
			if _, err := accessonly.NativeOptions(e.core, []string{"update"}); err == nil || err.Error() != install {
				t.Fatalf("native update: %v", err)
			}
			o, err := accessonly.NativeOptions(e.core, []string{"login"})
			if err != nil || o.Command != "login" || !o.NativeInvocation || !o.SkipBoot {
				t.Fatalf("native login: %+v %v", o, err)
			}
			if !accessonly.HelpPassthrough(e.name, []string{"mcp", "--help"}) || accessonly.HelpPassthrough(e.name, []string{"--", "--help"}) {
				t.Fatal("help passthrough")
			}
		})
	}
}

func TestEnginesUninstall(t *testing.T) {
	for _, e := range engines {
		t.Run(e.name, func(t *testing.T) {
			_, native := isolate(t, e.homeEnv)
			if err := os.MkdirAll(native, 0o700); err != nil {
				t.Fatal(err)
			}
			var requests []string
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				requests = append(requests, r.Method+" "+r.URL.RequestURI())
				if r.URL.Path == "/host/users" {
					_, _ = w.Write([]byte(`{"status":"ok","data":{"users":[]}}`))
					return
				}
				w.WriteHeader(http.StatusBadGateway)
			}))
			defer srv.Close()
			client := &orchestrator.Client{BaseURL: srv.URL, HTTP: srv.Client()}
			var stdout, stderr bytes.Buffer
			if err := accessonly.Uninstall(context.Background(), e.core, client, &stdout, &stderr); err != nil {
				t.Fatalf("uninstall: %v\n%s", err, stderr.String())
			}
			if want := []string{"POST /host/users", "DELETE /auth?engine=" + e.name}; !reflect.DeepEqual(requests, want) {
				t.Fatalf("requests %v, want %v", requests, want)
			}
			for _, line := range []string{e.wrapper + " uninstall: removed signed " + e.wrapper + " config", e.wrapper + " uninstall: removed private " + e.label + " installs"} {
				if !strings.Contains(stdout.String(), line) {
					t.Fatalf("stdout misses %q:\n%s", line, stdout.String())
				}
			}
			if !strings.Contains(stderr.String(), e.wrapper+" uninstall: shared cxx aliases and cron preserved") {
				t.Fatalf("stderr: %s", stderr.String())
			}
		})
	}
}
