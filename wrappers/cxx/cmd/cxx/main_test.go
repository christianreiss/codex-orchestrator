package main

import (
	"bytes"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/buildinfo"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func TestBareCXXRequiresEngine(t *testing.T) {
	var stdout, stderr bytes.Buffer
	if got := run("cxx", nil, &stdout, &stderr); got != 2 {
		t.Fatalf("exit = %d, want 2", got)
	}
	if stdout.Len() != 0 || !strings.Contains(stderr.String(), "cxx codex") || !strings.Contains(stderr.String(), "cxx claude") {
		t.Fatalf("unexpected output: stdout=%q stderr=%q", stdout.String(), stderr.String())
	}
}

// Emergency mode is intercepted before communicator setup and native-entry
// reconciliation, so a host with no usable signed config refuses without
// creating any state under HOME.
func TestEmergencyRefusesWithoutSignedConfigAndWritesNothing(t *testing.T) {
	tests := []struct {
		program string
		engine  string
		args    []string
	}{
		{"cxx", "codex", []string{"emergency", "codex", "--", "--version"}},
		{"cdx", "codex", []string{"emergency"}},
		{"clx", "claude", []string{"emergency"}},
		{"cgx", "grok", []string{"emergency"}},
		{"ckx", "kimi", []string{"emergency"}},
		{"cdx-0.9.184", "codex", []string{"emergency"}},
	}
	for _, tt := range tests {
		t.Run(tt.program, func(t *testing.T) {
			home := t.TempDir()
			t.Setenv("HOME", home)
			t.Setenv("XDG_CONFIG_HOME", "")
			for _, key := range []string{"CDX_CONFIG_PATH", "CLX_CONFIG_PATH", "CGX_CONFIG_PATH", "CKX_CONFIG_PATH"} {
				t.Setenv(key, "")
			}
			var stdout, stderr bytes.Buffer
			if got := run(tt.program, tt.args, &stdout, &stderr); got != 1 {
				t.Fatalf("exit = %d, want 1; stderr=%q", got, stderr.String())
			}
			if !strings.Contains(stderr.String(), "refusing to run "+tt.engine) {
				t.Fatalf("stderr = %q", stderr.String())
			}
			entries, err := os.ReadDir(home)
			if err != nil || len(entries) != 0 {
				t.Fatalf("emergency mode touched HOME: %v (err=%v)", entries, err)
			}
		})
	}
}

func TestSelectorHelpListsEmergency(t *testing.T) {
	var out bytes.Buffer
	printSelectorHelp(&out)
	if !strings.Contains(out.String(), "cxx emergency codex|claude|grok|kimi") ||
		!strings.Contains(out.String(), "cdx|clx|cgx|ckx emergency") {
		t.Fatalf("help = %q", out.String())
	}
}

func TestGlobalVersionUsesCommonIdentity(t *testing.T) {
	oldVersion, oldCommit, oldDate := Version, Commit, BuildDate
	t.Cleanup(func() { Version, Commit, BuildDate = oldVersion, oldCommit, oldDate })
	Version, Commit, BuildDate = "1.2.3", "abc123", "2026-07-29T00:00:00Z"

	var stdout, stderr bytes.Buffer
	if got := run("cxx", []string{"--version"}, &stdout, &stderr); got != 0 {
		t.Fatalf("exit = %d, stderr=%q", got, stderr.String())
	}
	if !strings.Contains(stdout.String(), "cxx 1.2.3 (commit abc123") {
		t.Fatalf("version output = %q", stdout.String())
	}
	if buildinfo.Version != Version {
		t.Fatalf("HTTP capability version = %q, running binary = %q", buildinfo.Version, Version)
	}
}

func TestAliasesAndExplicitSelectorsKeepPersonaIdentity(t *testing.T) {
	tests := []struct {
		name      string
		invokedAs string
		args      []string
		want      string
	}{
		{"cdx alias", "/usr/local/bin/cdx", []string{"--wrapper-version"}, "cdx "},
		{"clx alias", "/usr/local/bin/clx", []string{"--wrapper-version"}, "clx "},
		{"versioned cdx alias", "/usr/local/bin/cdx-0.7.2", []string{"--wrapper-version"}, "cdx "},
		{"versioned clx alias", "/usr/local/bin/clx-0.7.2", []string{"--wrapper-version"}, "clx "},
		{"explicit codex", "cxx", []string{"codex", "--wrapper-version"}, "cdx "},
		{"explicit claude", "cxx", []string{"claude", "--wrapper-version"}, "clx "},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			var stdout, stderr bytes.Buffer
			if got := run(tt.invokedAs, tt.args, &stdout, &stderr); got != 0 {
				t.Fatalf("exit = %d, stderr=%q", got, stderr.String())
			}
			if !strings.HasPrefix(stdout.String(), tt.want) {
				t.Fatalf("output = %q, want prefix %q", stdout.String(), tt.want)
			}
		})
	}
}

func TestVersionedAliasesRequireSemanticVersion(t *testing.T) {
	tests := []string{"cdx-debug", "clx-nightly", "cdx-0.7", "clx-0.7.2-rc.1"}
	for _, invokedAs := range tests {
		t.Run(invokedAs, func(t *testing.T) {
			var stdout, stderr bytes.Buffer
			if got := run(invokedAs, nil, &stdout, &stderr); got != 2 {
				t.Fatalf("exit = %d, want 2; stderr=%q", got, stderr.String())
			}
			if !strings.Contains(stderr.String(), "cannot select an engine") {
				t.Fatalf("stderr = %q", stderr.String())
			}
		})
	}
}

func TestUnknownSelectorFailsClosed(t *testing.T) {
	var stdout, stderr bytes.Buffer
	if got := run("cxx", []string{"gemini"}, &stdout, &stderr); got != 2 {
		t.Fatalf("exit = %d, want 2", got)
	}
	if !strings.Contains(stderr.String(), `unknown engine or global command "gemini"`) {
		t.Fatalf("stderr = %q", stderr.String())
	}
}

// TestHostSyncRunsEveryInstalledEngineAndReportsWorstExit: `cxx update` and
// `cxx sync` must converge a dual-engine host completely, and a broken engine
// must not be able to hide behind a healthy one.
func TestHostSyncRunsEveryInstalledEngineAndReportsWorstExit(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("XDG_CONFIG_HOME", dir)
	base := filepath.Join(dir, "codex-orchestrator")
	if err := os.MkdirAll(base, 0o755); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"cdx.json", "clx.json"} {
		if err := os.WriteFile(filepath.Join(base, name), []byte("{}"), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	var codexArgs, claudeArgs []string
	codexRun := func(args []string, _, _ io.Writer) int {
		codexArgs = args
		return 0
	}
	claudeRun := func(args []string, _, _ io.Writer) int {
		claudeArgs = args
		return 1
	}

	var stdout, stderr bytes.Buffer
	if got := syncEngines([]string{"--minimal"}, &stdout, &stderr, codexRun, claudeRun); got != 1 {
		t.Fatalf("exit = %d, want the worst engine exit (1)", got)
	}
	wantCodex := []string{"--config", filepath.Join(base, "cdx.json"), "sync", "--minimal"}
	if !reflect.DeepEqual(codexArgs, wantCodex) {
		t.Fatalf("codex argv = %v, want %v", codexArgs, wantCodex)
	}
	wantClaude := []string{"--config", filepath.Join(base, "clx.json"), "sync", "--minimal"}
	if !reflect.DeepEqual(claudeArgs, wantClaude) {
		t.Fatalf("claude argv = %v, want %v", claudeArgs, wantClaude)
	}
}

// TestHostSyncWithoutAnyInstalledEngineFails: silence here would look like a
// successful sync on a host that has nothing installed.
func TestHostSyncWithoutAnyInstalledEngineFails(t *testing.T) {
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	t.Setenv("CDX_CONFIG_PATH", "")
	t.Setenv("CLX_CONFIG_PATH", "")
	unreachable := func([]string, io.Writer, io.Writer) int {
		t.Fatal("persona was run without an installed config")
		return 0
	}
	var stdout, stderr bytes.Buffer
	if got := syncEngines(nil, &stdout, &stderr, unreachable, unreachable); got != 1 {
		t.Fatalf("exit = %d, want 1", got)
	}
	if !strings.Contains(stderr.String(), "no installed engine config found") {
		t.Fatalf("stderr = %q", stderr.String())
	}
}

func TestHostSyncReportsBrokenEngineAndContinuesHealthyEngines(t *testing.T) {
	for _, broken := range []string{"codex", "claude", "grok", "kimi"} {
		t.Run(broken, func(t *testing.T) {
			dir := t.TempDir()
			t.Setenv("XDG_CONFIG_HOME", dir)
			for _, name := range []string{"CDX_CONFIG_PATH", "CLX_CONFIG_PATH", "CGX_CONFIG_PATH"} {
				t.Setenv(name, "")
			}
			for engine, name := range map[string]string{"codex": "CDX_CONFIG_PATH", "claude": "CLX_CONFIG_PATH", "grok": "CGX_CONFIG_PATH", "kimi": "CKX_CONFIG_PATH"} {
				path := filepath.Join(dir, engine+".json")
				if engine != broken {
					if err := os.WriteFile(path, []byte(`{}`), 0600); err != nil {
						t.Fatal(err)
					}
				}
				t.Setenv(name, path)
			}
			calls := 0
			run := func([]string, io.Writer, io.Writer) int { calls++; return 0 }
			var stderr bytes.Buffer
			if code := syncEngines(nil, io.Discard, &stderr, run, run, run, run); code != 1 || calls != 3 || !strings.Contains(stderr.String(), broken+" config") {
				t.Fatalf("exit=%d calls=%d stderr=%s", code, calls, stderr.String())
			}
		})
	}
}

func TestConfigPathRejectsNonRegularFile(t *testing.T) {
	t.Setenv("CGX_CONFIG_PATH", t.TempDir())
	if _, err := configPathFor("grok"); err == nil {
		t.Fatal("directory accepted as config")
	}
	if _, err := configPathFor("unknown"); err == nil {
		t.Fatal("unknown engine fell back to Codex")
	}
}

func TestHostSyncRejectsUnknownArguments(t *testing.T) {
	var stdout, stderr bytes.Buffer
	if got := runHostSync([]string{"--nope"}, &stdout, &stderr); got != 2 {
		t.Fatalf("exit = %d, want 2", got)
	}
	if !strings.Contains(stderr.String(), "unknown argument") {
		t.Fatalf("stderr = %q", stderr.String())
	}
}

func TestSelectorHelpAdvertisesSync(t *testing.T) {
	var out bytes.Buffer
	printSelectorHelp(&out)
	if !strings.Contains(out.String(), "cxx sync") {
		t.Fatalf("help does not mention cxx sync: %q", out.String())
	}
}

// TestHostSyncAcceptsThePostUpdateArgv closes the loop between the two halves of
// `cxx update`: whatever postUpdateSyncArgv emits in host mode is the argv the
// re-exec lands on, and `cxx sync` has to accept every token of it. A rejected
// flag here means the new binary is installed and the content never syncs.
func TestHostSyncAcceptsThePostUpdateArgv(t *testing.T) {
	for _, argv := range [][]string{
		{},
		{"--minimal"},
		{"--silent"},
		{"--skip-boot"},
		{"--minimal", "--silent", "--skip-boot"},
	} {
		var stdout, stderr bytes.Buffer
		t.Setenv("XDG_CONFIG_HOME", t.TempDir())
		t.Setenv("CDX_CONFIG_PATH", "")
		t.Setenv("CLX_CONFIG_PATH", "")
		// No engine is installed here, so exit 1 is the expected "nothing to do"
		// answer; exit 2 would mean argument rejection, which is the bug.
		if got := runHostSync(argv, &stdout, &stderr); got == 2 {
			t.Fatalf("cxx sync rejected post-update argv %v: %q", argv, stderr.String())
		}
	}
}

func TestTransferHelpAllPersonas(t *testing.T) {
	for _, name := range []string{"cxx", "cdx", "clx", "cgx", "ckx"} {
		var stdout, stderr bytes.Buffer
		if code := run(name, []string{"transfer", "--help"}, &stdout, &stderr); code != 0 || !strings.Contains(stdout.String(), "transfer put") {
			t.Fatalf("%s: code=%d stdout=%s stderr=%s", name, code, &stdout, &stderr)
		}
	}
}

func TestSecretStoreHelpAllPersonas(t *testing.T) {
	for _, name := range []string{"cxx", "cdx", "clx", "cgx", "ckx"} {
		var stdout, stderr bytes.Buffer
		if code := run(name, []string{"secret", "--help"}, &stdout, &stderr); code != 0 || !strings.Contains(stdout.String(), "secret store SLUG") {
			t.Fatalf("%s: code=%d stdout=%s stderr=%s", name, code, &stdout, &stderr)
		}
	}
	var stdout, stderr bytes.Buffer
	if code := run("cxx", []string{"--help"}, &stdout, &stderr); code != 0 || !strings.Contains(stdout.String(), "cxx secret store SLUG") {
		t.Fatalf("selector help omits secret store: code=%d stdout=%s", code, &stdout)
	}
}

func TestSecretExecHelpAllPersonas(t *testing.T) {
	for _, name := range []string{"cxx", "cdx", "clx", "cgx", "ckx"} {
		for _, args := range [][]string{{"secret", "--help"}, {"secret", "exec", "--help"}} {
			var stdout, stderr bytes.Buffer
			if code := run(name, args, &stdout, &stderr); code != 0 || !strings.Contains(stdout.String(), "secret exec --env NAME=SLUG") {
				t.Fatalf("%s %v: code=%d stdout=%s stderr=%s", name, args, code, &stdout, &stderr)
			}
		}
	}
	var stdout, stderr bytes.Buffer
	if code := run("cxx", []string{"--help"}, &stdout, &stderr); code != 0 || !strings.Contains(stdout.String(), "cxx secret exec --env NAME=SLUG") {
		t.Fatalf("selector help omits secret exec: code=%d stdout=%s", code, &stdout)
	}
}

// What follows `secret exec ... --` is another program's command line. No
// persona may consume it: 127 names the command as given, where a filtered
// --no-rtk would leave no command (125) and a consumed --help would print help (0).
func TestSecretExecCommandLineIsNotWrapperGrammar(t *testing.T) {
	t.Setenv("RTK_DISABLED", "")
	for _, name := range []string{"cxx", "cdx", "clx", "cgx", "ckx"} {
		for _, command := range [][]string{{"--no-rtk"}, {"cxx-no-such-command-anywhere", "--help"}, {"cxx-no-such-command-anywhere", "--debug", "-4", "--no-rtk"}} {
			var stdout, stderr bytes.Buffer
			args := append([]string{"secret", "exec", "--env", "CXX_TEST_UNSET_SECRET=demo", "--"}, command...)
			if code := run(name, args, &stdout, &stderr); code != 127 || stdout.Len() != 0 || !strings.Contains(stderr.String(), command[0]) {
				t.Fatalf("%s %v: code=%d stdout=%s stderr=%s", name, command, code, &stdout, &stderr)
			}
		}
	}
	if os.Getenv("RTK_DISABLED") != "" {
		t.Fatal("--no-rtk after -- changed the wrapper's environment")
	}
}

func TestProjectFileHelpAllPersonas(t *testing.T) {
	for _, name := range []string{"cxx", "cdx", "clx", "cgx", "ckx"} {
		var stdout, stderr bytes.Buffer
		if code := run(name, []string{"project", "--help"}, &stdout, &stderr); code != 0 || !strings.Contains(stdout.String(), "project file put") {
			t.Fatalf("%s: code=%d stdout=%s stderr=%s", name, code, &stdout, &stderr)
		}
	}
}

// Signing in is the first thing a new host needs; the selector help names the
// command (FR-38).
func TestSelectorHelpListsSignIn(t *testing.T) {
	var out bytes.Buffer
	printSelectorHelp(&out)
	if !strings.Contains(out.String(), "  cdx|clx|cgx|ckx login ") {
		t.Fatalf("help = %q", out.String())
	}
}
