package accessonly_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountpool"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/app/accessonly"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/app/grok"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/app/kimi"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	grokengine "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/grok"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/ipc"
	kimiengine "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/kimi"
	orchestrator "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/codex/orchestrator"
)

// Each moved slice runs once per access-only engine with that engine's own
// core, so a slice that drifts for one engine fails here by name.
var engines = []struct {
	name, wrapper, label, homeEnv, binEnv, version string
	core                                           accessonly.Engine
	resume                                         []string
	// printsSyncFailure: Kimi prints a failed maintenance sync and returns
	// it bare; Grok names the step in the returned error instead.
	printsSyncFailure bool
	// reminderInAgents: Kimi's memory reminder is a prefix of AGENTS.md.
	reminderInAgents bool
	fatalAuth        func(error) bool
}{
	{"grok", "cgx", "Grok", "GROK_HOME", "CGX_GROK_BIN", "1.0.46", grok.AccessCore(), []string{"--resume"}, false, false, grokengine.FatalAuthError},
	{"kimi", "ckx", "Kimi", "KIMI_CODE_HOME", "CKX_KIMI_BIN", "2.5.1", kimi.AccessCore(), []string{"-S"}, true, true, kimiengine.FatalAuthError},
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

func TestEnginesMaintenance(t *testing.T) {
	for _, e := range engines {
		t.Run(e.name, func(t *testing.T) {
			isolate(t, e.homeEnv)
			t.Setenv("CXX_CRON_COORDINATED", "1")
			cli := filepath.Join(t.TempDir(), e.name)
			if err := os.WriteFile(cli, []byte("#!/bin/sh\nprintf '"+e.name+" "+e.version+"\\n'\n"), 0o700); err != nil {
				t.Fatal(err)
			}
			t.Setenv(e.binEnv, cli)
			var checked, reported string
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				raw, _ := io.ReadAll(r.Body)
				switch r.URL.Path {
				case "/cron/check":
					checked = string(raw)
					_, _ = w.Write([]byte(`{"action":"no_update"}`))
				case "/cron/report":
					reported = string(raw)
					_, _ = w.Write([]byte(`{"status":"ok"}`))
				default:
					w.WriteHeader(http.StatusNotFound)
				}
			}))
			defer srv.Close()
			cfg := &config.Config{Engine: e.name}
			cfg.Host.EnginesList = []string{e.name}
			client := &orchestrator.Client{BaseURL: srv.URL, HTTP: srv.Client()}
			// Hold the engine's content-sync lock: the tick reports, then its
			// sync fails, which each engine reports its own way.
			lock, err := ipc.TryAcquireExclusive(e.wrapper + "-sync")
			if err != nil {
				t.Fatal(err)
			}
			defer lock.Release()
			var stdout, stderr bytes.Buffer
			err = accessonly.Maintenance(context.Background(), e.core, cfg, client, true, &stdout, &stderr)
			if err == nil || !strings.Contains(err.Error(), "managed sync paused by an active session") {
				t.Fatalf("maintenance: %v", err)
			}
			if !strings.Contains(checked, `"engine":"`+e.name+`","client_version":"`+e.version+`"`) || !strings.Contains(reported, `"engine":"`+e.name+`","client_version":"`+e.version+`"`) {
				t.Fatalf("check %s report %s", checked, reported)
			}
			if want := "update: " + e.label + " version unchanged (wrapper "; !strings.HasPrefix(stdout.String(), want) || !strings.Contains(stdout.String(), ", "+e.name+" "+e.version+", no updates, reported=true)") {
				t.Fatalf("stdout %q", stdout.String())
			}
			printed := strings.Contains(stderr.String(), e.wrapper+" update: managed content sync failed:")
			if printed != e.printsSyncFailure {
				t.Fatalf("sync failure printed=%v: %q", printed, stderr.String())
			}
		})
	}
}

func TestEnginesManagedSync(t *testing.T) {
	for _, e := range engines {
		t.Run(e.name, func(t *testing.T) {
			_, native := isolate(t, e.homeEnv)
			var requests []string
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				raw, _ := io.ReadAll(r.Body)
				requests = append(requests, r.Method+" "+r.URL.RequestURI())
				w.Header().Set("Content-Type", "application/json")
				switch r.URL.Path {
				case "/sync/bootstrap":
					if !strings.Contains(string(raw), `"engine":"`+e.name+`","include_auth":false`) {
						t.Errorf("bootstrap body %s", raw)
					}
					_, _ = w.Write([]byte(`{"status":"ok","data":{"agents":{"status":"updated","content":"# fleet\n"},"config":{"status":"updated","content":"[models]\ndefault='m'\n","owned_paths":["models.default"]},"memory_routing":{"enabled":true,"content":"reminder"}}}`))
				default:
					_, _ = w.Write([]byte(`{"status":"ok","data":{}}`))
				}
			}))
			defer srv.Close()
			cfg := &config.Config{Engine: e.name}
			cfg.Host.EnginesList = []string{e.name}
			client := &orchestrator.Client{BaseURL: srv.URL, HTTP: srv.Client()}
			for i := 0; i < 2; i++ {
				summary, err := accessonly.SyncMeasuredManagedWith(context.Background(), e.core, cfg, client, false)
				if err != nil {
					t.Fatalf("sync %d: %v", i+1, err)
				}
				if !summary.Config.Checked || summary.Config.Updated != (i == 0) || !summary.Skills.Checked {
					t.Fatalf("sync %d summary %+v", i+1, summary)
				}
			}
			if want := "GET /skills?engine=" + e.name; requests[1] != want {
				t.Fatalf("requests %v, want %s second", requests, want)
			}
			agents, err := os.ReadFile(filepath.Join(native, "AGENTS.md"))
			if err != nil {
				t.Fatal(err)
			}
			if !strings.HasSuffix(string(agents), "# fleet\n") || strings.Contains(string(agents), "reminder") != e.reminderInAgents {
				t.Fatalf("AGENTS.md = %q", agents)
			}
		})
	}
}

func TestEnginesStartupAuth(t *testing.T) {
	for _, e := range engines {
		t.Run(e.name, func(t *testing.T) {
			isolate(t, e.homeEnv)
			status, body := http.StatusOK, `{"status":"valid"}`
			var sent string
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				raw, _ := io.ReadAll(r.Body)
				sent = string(raw)
				w.WriteHeader(status)
				_, _ = w.Write([]byte(body))
			}))
			defer srv.Close()
			client := &orchestrator.Client{BaseURL: srv.URL, HTTP: srv.Client(), Pool: accountpool.Load(e.name, filepath.Join(t.TempDir(), "auth.json"), srv.URL)}
			type answer struct{ Status string }
			read := func(a *answer) string { return a.Status }
			got, err := accessonly.RetrieveStartupAuth(context.Background(), e.core, client, true, false, io.Discard, read)
			if err != nil || got.Status != "valid" || sent != `{"command":"retrieve","engine":"`+e.name+`","metadata_only":true}` {
				t.Fatalf("retrieve: %+v %v sent %s", got, err, sent)
			}
			status, body = http.StatusLocked, `{"code":"insecure_pending"}`
			if _, err := accessonly.RetrieveStartupAuth(context.Background(), e.core, client, true, false, io.Discard, read); err == nil || !strings.Contains(err.Error(), "approval is required") {
				t.Fatalf("headless pending: %v", err)
			}

			suspended := &config.Config{Host: config.Host{EnginesList: []string{e.name}, FleetDisabledEngines: []string{e.name}}}
			outage := &url.Error{Op: "Post", URL: srv.URL, Err: errors.New("refused")}
			if err := accessonly.LaunchRefusal(e.name, suspended, outage); err == nil || err.Error() != config.FleetDisabledMessage(e.name) {
				t.Fatalf("outage under suspension: %v", err)
			}
			if err := accessonly.LaunchRefusal(e.name, &config.Config{}, outage); err != nil {
				t.Fatalf("outage without suspension: %v", err)
			}
			if err := accessonly.LaunchRefusal(e.name, &config.Config{}, &orchestrator.HTTPError{StatusCode: 403, Code: "engine_disabled", Scope: "host"}); err == nil || err.Error() != config.EngineDisabledMessage(e.name, config.EngineDisabledScopeHost) {
				t.Fatalf("host removal: %v", err)
			}

			plain := &config.Config{Host: config.Host{EnginesList: []string{e.name}}}
			if accessonly.EngineDrift(e.name, plain, &accessonly.StartupHost{EnginesList: []string{e.name}}) || !accessonly.EngineDrift(e.name, plain, &accessonly.StartupHost{Engines: "codex," + e.name}) || !accessonly.EngineDrift(e.name, suspended, nil) {
				t.Fatal("engine drift")
			}
		})
	}
}

type fakeLeaseRuntime struct{ applied, initialized int }

func (f *fakeLeaseRuntime) Apply(json.RawMessage, int64) error { f.applied++; return nil }
func (f *fakeLeaseRuntime) Initialize(context.Context, ...*accountpool.LeaseResponse) error {
	f.initialized++
	return nil
}
func (f *fakeLeaseRuntime) StartAuthBroker(context.Context) error { return nil }

func TestEnginesStartLease(t *testing.T) {
	for _, e := range engines {
		t.Run(e.name, func(t *testing.T) {
			isolate(t, e.homeEnv)
			var sessions string
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				raw, _ := io.ReadAll(r.Body)
				if r.URL.Path == "/auth/sessions" {
					sessions = string(raw)
				}
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusConflict)
				_, _ = w.Write([]byte(`{"status":"error","code":"no_account_available","message":"no account"}`))
			}))
			defer srv.Close()
			pool := accountpool.Load(e.name, filepath.Join(t.TempDir(), "auth.json"), srv.URL)
			client := &orchestrator.Client{BaseURL: srv.URL, HTTP: srv.Client(), Pool: pool}
			rt := &fakeLeaseRuntime{}
			label := e.core.Label()

			pool.Capable = false
			release, lease, code, err := accessonly.StartLease(context.Background(), label, &config.Config{}, client, pool, rt, nil, true)
			release()
			if lease != nil || code != 1 || err == nil || err.Error() != label+" account lease unavailable" {
				t.Fatalf("lease without pool: %v %d %v", lease, code, err)
			}

			pool.Capable = true
			release, lease, code, err = accessonly.StartLease(context.Background(), label, &config.Config{}, client, pool, rt, nil, true)
			release()
			if lease != nil || code != 1 || err == nil || !strings.Contains(sessions, `"engine":"`+e.name+`"`) || rt.applied != 0 || rt.initialized != 0 {
				t.Fatalf("refused lease: %v %d %v body %s rt %+v", lease, code, err, sessions, rt)
			}
		})
	}
}

func TestEnginesReadiness(t *testing.T) {
	for _, e := range engines {
		t.Run(e.name, func(t *testing.T) {
			// Each engine's own fatal-auth classification decides; a
			// transient failure keeps the loop running.
			fatal := e.fatalAuth
			calls := 0
			ended := make(chan struct{})
			done := make(chan struct{})
			go func() {
				defer close(done)
				accessonly.Readiness(context.Background(), time.Millisecond, func(_ context.Context, timeout time.Duration) error {
					calls++
					if timeout != 6*time.Second {
						t.Errorf("call timeout %s", timeout)
					}
					if calls < 3 {
						return errors.New("transient")
					}
					return &orchestrator.HTTPError{StatusCode: http.StatusUnauthorized, Code: "auth_revoked"}
				}, fatal, func() { close(ended) })
			}()
			<-done
			select {
			case <-ended:
			default:
				t.Fatal("fatal credential did not end the session")
			}
			if calls != 3 || !fatal(&orchestrator.HTTPError{StatusCode: http.StatusUnauthorized, Code: "auth_revoked"}) {
				t.Fatalf("calls %d", calls)
			}
			ctx, cancel := context.WithCancel(context.Background())
			cancel()
			accessonly.Readiness(ctx, time.Millisecond, func(context.Context, time.Duration) error { t.Error("refreshed after cancel"); return nil }, fatal, func() { t.Error("ended after cancel") })
		})
	}
}
