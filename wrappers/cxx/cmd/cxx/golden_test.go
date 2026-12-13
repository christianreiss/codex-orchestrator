package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"testing"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/buildinfo"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/codex/orchestrator"
	ui "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/terminalui"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/testhome"
	coreupdate "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/update"
)

// assertGolden compares got with testdata/name. A missing file is written
// once from the code under test; an existing one is never rewritten.
func assertGolden(t *testing.T, name, got string) {
	t.Helper()
	path := filepath.Join("testdata", name)
	want, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		if err := os.WriteFile(path, []byte(got), 0o644); err != nil {
			t.Fatal(err)
		}
		t.Fatalf("created %s; run again", path)
	}
	if err != nil {
		t.Fatal(err)
	}
	if string(want) != got {
		t.Fatalf("%s changed:\n--- want\n%s\n--- got\n%s", path, want, got)
	}
}

// Per-engine facts that cmd/cxx derives from an engine name or alias.
func TestEngineTablesGolden(t *testing.T) {
	t.Setenv("HOME", "/home/fixture")
	t.Setenv("XDG_CONFIG_HOME", "")
	var b strings.Builder
	b.WriteString("== persona for program name\n")
	for _, name := range []string{"cdx", "clx", "cgx", "ckx", "cxx", "CDX.exe", "/usr/local/bin/clx", "cgx-0.9.12", "ckx-1.2", "cdx-1.2.3.4", "clx-1.x.3",
		"codex", "claude", "grok", "kimi", "cxx-0.9.1", "", "other"} {
		fmt.Fprintf(&b, "%q => %q\n", name, personaForProgramName(name))
	}
	b.WriteString("== persona prefix\n")
	for _, engine := range []string{"codex", "claude", "grok", "kimi", "", "other"} {
		fmt.Fprintf(&b, "%q => %q\n", engine, personaPrefix(engine))
	}
	b.WriteString("== explicit config path, native override, default config path\n")
	for _, key := range []string{"CDX_CONFIG_PATH", "CLX_CONFIG_PATH", "CGX_CONFIG_PATH", "CKX_CONFIG_PATH", "CDX_CODEX_BIN", "CLX_CLAUDE_BIN", "CGX_GROK_BIN", "CKX_KIMI_BIN"} {
		t.Setenv(key, "")
	}
	for _, engine := range []string{"codex", "claude", "grok", "kimi", "other"} {
		fmt.Fprintf(&b, "%s unset: explicit=%t override=%t\n", engine, explicitConfigPath(engine), nativeOverride(engine))
		path, err := config.DefaultPathForEngine(engine)
		fmt.Fprintf(&b, "%s default: %s %v\n", engine, path, err)
	}
	for _, key := range []string{"CDX_CONFIG_PATH", "CLX_CONFIG_PATH", "CGX_CONFIG_PATH", "CKX_CONFIG_PATH", "CDX_CODEX_BIN", "CLX_CLAUDE_BIN", "CGX_GROK_BIN", "CKX_KIMI_BIN"} {
		t.Setenv(key, " set ")
		var row []string
		for _, engine := range []string{"codex", "claude", "grok", "kimi", "other"} {
			row = append(row, fmt.Sprintf("%s=%t/%t", engine, explicitConfigPath(engine), nativeOverride(engine)))
		}
		fmt.Fprintf(&b, "%s set: %s\n", key, strings.Join(row, " "))
		t.Setenv(key, "  ")
		row = row[:0]
		for _, engine := range []string{"codex", "claude", "grok", "kimi", "other"} {
			row = append(row, fmt.Sprintf("%s=%t/%t", engine, explicitConfigPath(engine), nativeOverride(engine)))
		}
		fmt.Fprintf(&b, "%s blank: %s\n", key, strings.Join(row, " "))
		t.Setenv(key, "")
	}
	b.WriteString("== default host update deps for an unknown engine\n")
	deps := defaultHostUpdateDeps()
	bogus := &config.Config{Engine: "bogus"}
	fmt.Fprintf(&b, "version=%q\n", deps.version(context.Background(), "bogus"))
	fmt.Fprintf(&b, "protect=%v\n", deps.protect(context.Background(), bogus))
	fmt.Fprintf(&b, "install=%v\n", deps.install(context.Background(), bogus, "1.0.0", true))
	fmt.Fprintf(&b, "sync=%v\n", deps.sync(context.Background(), bogus))
	fmt.Fprintf(&b, "guard=%v\n", guardUpdateHost(bogus))
	b.WriteString("== dispatch refusals\n")
	for _, tc := range []struct {
		invokedAs string
		args      []string
	}{{"cxx", []string{"gemini"}}, {"weird", []string{"gemini"}}, {"weird", []string{"x"}}, {"cxx", []string{"--version", "extra"}}} {
		var stdout, stderr bytes.Buffer
		code := run(tc.invokedAs, tc.args, &stdout, &stderr)
		fmt.Fprintf(&b, "%s %v => %d\nstdout:\n%sstderr:\n%s", tc.invokedAs, tc.args, code, stdout.String(), stderr.String())
	}
	b.WriteString("== selector help\n")
	printSelectorHelp(&b)
	assertGolden(t, "engine_tables.golden", b.String())
}

// The order in which `cxx update` protects credentials, replaces itself and
// continues, and what it prints on each failure.
func TestHostUpdateWrapperTransactionGolden(t *testing.T) {
	type scenario struct {
		name      string
		continued bool
		target    string
		edit      func(*updateFixture, func(string))
	}
	fail := func(step string, at int) func(*updateFixture, func(string)) {
		return func(f *updateFixture, trace func(string)) {
			n := 0
			switch step {
			case "protect":
				f.deps.protect = func(_ context.Context, cfg *config.Config) error {
					n++
					trace("protect " + cfg.Engine)
					if n == at {
						return errors.New("pending login could not be uploaded")
					}
					return nil
				}
			case "install":
				f.deps.installWrapper = func(_ context.Context, cfg *config.Config, w *orchestrator.CronWrapperBlock) (string, error) {
					trace("install " + cfg.Engine + " " + w.TargetVersion)
					return "", &coreupdate.RefusedError{Version: w.TargetVersion, Err: errors.New("the signed configuration of this host does not name this release")}
				}
			case "reexec":
				f.deps.reexec = func(exe, target string, args []string) error {
					trace("reexec " + exe + " " + target + " " + strings.Join(args, " "))
					return errors.New("exec format error")
				}
			}
		}
	}
	for _, sc := range []scenario{
		{name: "update", target: "0.9.38"},
		{name: "protect fails before install", target: "0.9.38", edit: fail("protect", 2)},
		{name: "protect fails after install", target: "0.9.38", edit: fail("protect", 3)},
		{name: "install refused", target: "0.9.38", edit: fail("install", 0)},
		{name: "reexec fails", target: "0.9.38", edit: fail("reexec", 0)},
		{name: "downgrade", target: "0.9.36"},
		{name: "current", target: "0.9.37"},
		{name: "continued", target: "0.9.38", continued: true},
	} {
		t.Run(sc.name, func(t *testing.T) {
			f := newUpdateFixture(t, "codex", "grok")
			var mu sync.Mutex
			var calls []string
			trace := func(s string) { mu.Lock(); calls = append(calls, s); mu.Unlock() }
			f.deps.check = func(_ context.Context, cfg *config.Config, _ string) (*orchestrator.CronCheckResponse, error) {
				trace("check " + cfg.Engine)
				return &orchestrator.CronCheckResponse{Action: "no_update", Wrapper: &orchestrator.CronWrapperBlock{Action: "update", TargetVersion: sc.target, SHA256: strings.Repeat("a", 64)}}, nil
			}
			f.deps.protect = func(_ context.Context, cfg *config.Config) error { trace("protect " + cfg.Engine); return nil }
			f.deps.installWrapper = func(_ context.Context, cfg *config.Config, w *orchestrator.CronWrapperBlock) (string, error) {
				trace("install " + cfg.Engine + " " + w.TargetVersion)
				return "/verified/cxx", nil
			}
			f.deps.reexec = func(exe, target string, args []string) error {
				trace("reexec " + exe + " " + target + " " + strings.Join(args, " "))
				return nil
			}
			sync := f.deps.sync
			f.deps.sync = func(ctx context.Context, cfg *config.Config) error {
				trace("sync " + cfg.Engine)
				return sync(ctx, cfg)
			}
			if sc.edit != nil {
				sc.edit(f, trace)
			}
			var out bytes.Buffer
			code := updateHost(context.Background(), []string{"--minimal"}, &out, ui.Caps{}, f.deps, sc.continued)
			var b strings.Builder
			fmt.Fprintf(&b, "code=%d\n", code)
			// Engine checks run in parallel during a continuation.
			if sc.continued {
				sort.Strings(calls)
			}
			for _, c := range calls {
				b.WriteString("call " + c + "\n")
			}
			b.WriteString(out.String())
			assertGolden(t, "update_transaction_"+strings.ReplaceAll(sc.name, " ", "_")+".golden", b.String())
		})
	}
}

// What both update routes ask the server.
func TestUpdateRoutesWireGolden(t *testing.T) {
	// The client names its platform and build; the golden was recorded on
	// linux/amd64 (CI) with an unstamped build.
	if runtime.GOOS+"/"+runtime.GOARCH != "linux/amd64" {
		t.Skip("update_wire.golden is recorded on linux/amd64")
	}
	oldBuild := buildinfo.Version
	buildinfo.Version = "dev"
	t.Cleanup(func() { buildinfo.Version = oldBuild })
	// The communicator probe names the installed Claude CLI: pin it, so the
	// golden does not depend on this machine.
	testhome.Isolate(t)
	cli := filepath.Join(t.TempDir(), "claude")
	if err := os.WriteFile(cli, []byte("#!/bin/sh\necho '2.0.0 (Claude Code)'\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("CLX_CLAUDE_BIN", cli)
	var (
		mu  sync.Mutex
		log strings.Builder
	)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		raw, _ := io.ReadAll(r.Body)
		var headers []string
		for name, values := range r.Header {
			switch name {
			case "Accept-Encoding", "Content-Length", "Traceparent":
				continue
			}
			headers = append(headers, name+": "+strings.Join(values, ","))
		}
		sort.Strings(headers)
		var body any
		_ = json.Unmarshal(raw, &body)
		canonical, _ := json.Marshal(body)
		fmt.Fprintf(&log, "%s %s?%s\n  %s\n  body %s\n", r.Method, r.URL.Path, r.URL.RawQuery, strings.Join(headers, "\n  "), canonical)
		_, _ = w.Write([]byte(`{"action":"no_update","wrapper":{"action":"update","target_version":"0.9.99","sha256":"` + strings.Repeat("a", 64) + `","url":"/cxx"}}`))
	}))
	defer srv.Close()
	old := Version
	Version = "0.9.37"
	t.Cleanup(func() { Version = old })
	cfg := &config.Config{Engine: "claude", Orchestrator: config.Orchestrator{BaseURL: srv.URL, APIKey: "fixture-key"}}
	check, err := defaultHostUpdateDeps().check(context.Background(), cfg, "2.0.0")
	mu.Lock()
	fmt.Fprintf(&log, "cxx update check => %+v %v\n", check.Wrapper, err)
	mu.Unlock()
	env := &fakeUpdaterEnv{}
	check, err = newCommUpdater(env).check(context.Background(), cfg)
	mu.Lock()
	fmt.Fprintf(&log, "communicator check => %+v %v\n", check.Wrapper, err)
	mu.Unlock()
	assertGolden(t, "update_wire.golden", log.String())
}
