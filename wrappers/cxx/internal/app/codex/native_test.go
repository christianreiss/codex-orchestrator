package codexapp

import (
	"bytes"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/nativeargs"
)

func TestNativeInvocationPreservesArgumentsAndBypassesWrapperGrammar(t *testing.T) {
	for _, args := range [][]string{
		{"status"}, {"update"}, {"doctor"}, {"profile", "work"}, {"work"},
		{"--status"}, {"--update"},
		{"--execute", "literal prompt"}, {"--resume", "session"},
		{"--config", "approval_policy=\"never\"", "--", "status"},
		{"exec", "--json", "exact prompt"}, {"resume", "native-session"},
	} {
		t.Run(args[0], func(t *testing.T) {
			f, positional, passthrough := invocationFlags(args, true)
			if !reflect.DeepEqual(f, flags{}) {
				t.Fatalf("interpreted native wrapper flags: %+v", f)
			}
			sub, subArgs := resolveCommand(f, positional)
			if sub != "run" || len(subArgs) != 0 {
				t.Fatalf("native command dispatched to %q %v", sub, subArgs)
			}
			if !reflect.DeepEqual(passthrough, args) {
				t.Fatalf("native argv = %v, want %v", passthrough, args)
			}
			passthrough[0] = "changed"
			if args[0] == "changed" {
				t.Fatal("native argv shares caller storage")
			}
		})
	}
}

func TestWrapperInvocationStillParsesStatus(t *testing.T) {
	f, positional, passthrough := invocationFlags([]string{"--status"}, false)
	sub, _ := resolveCommand(f, positional)
	if sub != "status" || len(passthrough) != 0 {
		t.Fatalf("wrapper dispatch = %q %v", sub, passthrough)
	}
}

func TestNativeDiagnosticsUseVendorWithoutFleetConfig(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("CODEX_HOME", filepath.Join(home, ".codex"))
	cli := filepath.Join(home, "vendor-codex")
	if err := os.WriteFile(cli, []byte("#!/bin/sh\nprintf '%s\\n' \"$@\"\nexit 7\n"), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("CDX_CODEX_BIN", cli)
	for _, args := range [][]string{{"queue", "--resume", "--help"}, {"help", "queue"}, {"queue", "--thread", "fixture", "--help"}, {"archive", "--help"}, {"unarchive", "--help"}, {"help", "delete"}, {"--version"}, {"-V"}, {"--help"}, {"--config", "model=fixture", "--help"}, {"agents", "--help"}, {"agents", "--no-daemon", "--help"}, {"help", "agents"}, {"--model", "fixture", "agents", "--help"}} {
		var out, errOut bytes.Buffer
		if code := RunNative(args, &out, &errOut); code != 7 || out.String() != strings.Join(args, "\n")+"\n" {
			t.Fatalf("native %v: code %d output %q stderr %q", args, code, out.String(), errOut.String())
		}
	}
}

func TestNativeAuthCommandsKeepManagedBoundaryAndGlobalArgs(t *testing.T) {
	for _, args := range [][]string{{"login", "status"}, {"logout"}, {"-c", "model=fixture", "login", "--device-auth"}, {"--profile", "work", "logout"}} {
		f, pos, pass := invocationFlags(args, true)
		sub, _ := resolveCommand(f, pos)
		if sub != nativeSubcommand(args) || !reflect.DeepEqual(pass, args) {
			t.Fatalf("auth command %v routed to %s %v", args, sub, pass)
		}
	}
	if got := nativeSubcommand([]string{"--model", "login", "exec", "prompt"}); got != "exec" {
		t.Fatalf("flag value routed as auth command: %s", got)
	}
}

func TestNativeCommandAliasesAndCurrentOptionValues(t *testing.T) {
	for _, command := range []string{"e", "a", "migrate-nfs-db"} {
		if isProfileShorthand(command) || !isHelpPassthrough([]string{command, "--help"}) {
			t.Fatalf("native alias treated as profile: %s", command)
		}
	}
	for _, flag := range []string{"--add-dir", "--remote-auth-token-env"} {
		if got := nativeSubcommand([]string{flag, "login", "e", "prompt"}); got != "e" {
			t.Fatalf("value became auth command: %s => %s", flag, got)
		}
	}
	if !nativeHeadless([]string{"e", "prompt"}) {
		t.Fatal("exec alias not headless")
	}
	if reservedCodexSubcommands["mcp-server"] {
		t.Fatal("removed MCP server command still advertised")
	}
}

func TestVariadicImagesAreNeverManagedCommands(t *testing.T) {
	for _, name := range []string{"login", "logout", "exec", "e", "resume", "agents"} {
		args := []string{"--image", "first.png", name}
		_, pos, pass := invocationFlags(args, true)
		if len(pos) != 0 || nativeSubcommand(args) != "" || nativeHeadless(args) || !reflect.DeepEqual(pass, args) {
			t.Fatalf("image %s became command: %q %q", name, pos, pass)
		}
		if !isHelpPassthrough(append(args, "--help")) {
			t.Fatalf("image %s hid root help", name)
		}
	}
	for _, args := range [][]string{{"--image=first.png", "login"}, {"-ifirst.png", "login"}} {
		if nativeSubcommand(args) != "login" {
			t.Fatalf("inline image swallowed command: %q", args)
		}
	}
	if isHelpPassthrough([]string{"exec", "--model", "--help"}) {
		t.Fatal("subcommand help scanner stole a value")
	}
}

func TestUnsupportedNativeServicesFailBeforeConfig(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	for _, args := range [][]string{{"queue"}, {"queue", "--resume", "--thread", "fixture", "--message", "text"}, {"queue", "--thread", "fixture", "--message", "--help"}, {"queue", "--thread", "fixture", "--message", "--resume"}, {"archive"}, {"unarchive"}, {"delete"}, {"agents"}, {"agents", "--no-daemon"}, {"agents", "--no-daemon", "--remote", "unix:///tmp/unmanaged.sock"}, {"--model", "fixture", "agents"}, {"prompt", "agents"}, {"--image=a.png", "agents"}, {"remote-control"}, {"--model", "fixture", "exec-server"}, {"app-server", "--listen", "unix:///tmp/unmanaged.sock"}, {"--remote", "unix:///tmp/unmanaged.sock"}} {
		var out, stderr bytes.Buffer
		if code := RunNative(args, &out, &stderr); code != 2 || !strings.Contains(stderr.String(), "separate managed auth/session lifecycle") {
			t.Fatalf("%q: %d %s", args, code, stderr.String())
		}
	}
}

func TestNativePromptBeforeSubcommandRetainsHelpAndAuth(t *testing.T) {
	f, pos, pass := invocationFlags([]string{"hello", "login", "--help"}, true)
	if !f.helpPassthrough || len(pos) != 1 || pos[0] != "login" || len(pass) != 3 {
		t.Fatalf("prompt-prefixed login lost help/auth boundary: %+v %q %q", f, pos, pass)
	}
}

func TestAgentsValuesDoNotBecomeDaemonStarts(t *testing.T) {
	for _, args := range [][]string{{"--image", "a.png", "agents"}, {"--image=agents"}, {"--model", "agents"}, {"--", "agents"}, {"exec", "--", "agents"}} {
		if service := nativeargs.UnsupportedService("codex", args); service != "" {
			t.Fatalf("value %q became daemon start %q", args, service)
		}
	}
}

func TestNativeLoginStatusIgnoresRootAndOptionValues(t *testing.T) {
	for _, args := range [][]string{{"--model", "fixture", "login", "status"}, {"login", "-c", "model='x'", "status"}} {
		if !loginStatusInvocation(nil, args) {
			t.Fatalf("native status became login/upload: %q", args)
		}
	}
	for _, args := range [][]string{{"--model", "status", "login"}, {"status", "login"}} {
		if loginStatusInvocation(nil, args) {
			t.Fatalf("native option/root prompt became status: %q", args)
		}
	}
}

func TestNativeMaintenanceCannotMigrateOrSelfUpdateBeforeConfig(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	for _, tc := range []struct {
		args    []string
		message string
	}{
		{[]string{"migrate-nfs-db", "--staging-dir", "login"}, "all clients on every host"},
		{[]string{"--config", "model=fixture", "migrate-nfs-db"}, "all clients on every host"},
		{[]string{"update"}, "fleet-managed; use cdx update"},
	} {
		var out, stderr bytes.Buffer
		if code := RunNative(tc.args, &out, &stderr); code != 2 || !strings.Contains(stderr.String(), tc.message) {
			t.Fatalf("%q: %d %s", tc.args, code, stderr.String())
		}
	}
	var out, stderr bytes.Buffer
	if code := Run([]string{"migrate-nfs-db"}, &out, &stderr); code != 2 || !strings.Contains(stderr.String(), "all clients on every host") {
		t.Fatalf("wrapper migration: %d %s", code, stderr.String())
	}
}

// A native utility (`CODEX_HOME=/tmp/x codex mcp add …`) arrives as `run` with
// the whole argv. It must take the raw path `cdx mcp …` already takes, so no
// managed bundle sync writes the fleet bearer into that CODEX_HOME and no boot
// banner is printed; conversations keep the managed lifecycle.
func TestNativeUtilitiesBypassManagedLifecycle(t *testing.T) {
	for _, args := range [][]string{
		{"mcp", "add", "demo", "--url", "http://localhost:1/mcp"}, {"mcp", "list"},
		{"--config", "model=fixture", "mcp", "list"}, {"completion", "bash"},
		{"features", "list"}, {"sandbox", "linux", "true"}, {"debug"}, {"plugin"},
	} {
		f, positional, passthrough := invocationFlags(args, true)
		sub, rest := resolveCommand(f, positional)
		got, conversation := sessionCommandArgs(sub, rest, passthrough)
		if conversation || !reflect.DeepEqual(got, args) {
			t.Fatalf("native utility %q entered the managed lifecycle (conversation=%v, args=%q)", args, conversation, got)
		}
		if conversationArgs(append(append([]string{}, rest...), passthrough...)) {
			t.Fatalf("native utility %q would request background maintenance", args)
		}
	}
	for _, args := range [][]string{nil, {"hello"}, {"--model", "fixture"}, {"exec", "prompt"}, {"e", "prompt"}, {"review"}, {"resume", "--last"}, {"fork", "--last"}} {
		f, positional, passthrough := invocationFlags(args, true)
		sub, rest := resolveCommand(f, positional)
		got, conversation := sessionCommandArgs(sub, rest, passthrough)
		if !conversation || len(got) != len(args) {
			t.Fatalf("native conversation %q bypassed the managed lifecycle (args=%q)", args, got)
		}
	}
}

// A Fleet Advisor daemon turn pins effort with `-c model_reasoning_effort=…`
// at the root, beside --model (agentbus codexArgs). The wrapper's own
// --config would take the pair as its config path; -c must reach native
// Codex unchanged and still count as a headless exec (resume) turn.
func TestHeadlessEffortOverrideReachesNativeCodex(t *testing.T) {
	for _, tail := range [][]string{
		{"exec", "--json", "--skip-git-repo-check", "-"},
		{"exec", "resume", "--json", "--skip-git-repo-check", "thread", "-"},
	} {
		argv := append([]string{"--skip-boot", "run", "--model", "gpt-fixture", "-c", "model_reasoning_effort=high"}, tail...)
		f, positional, passthrough := invocationFlags(argv, false)
		if f.configPath != "" || !f.skipBoot {
			t.Fatalf("wrapper consumed a native option: %+v", f)
		}
		sub, rest := resolveCommand(f, positional)
		got, conversation := sessionCommandArgs(sub, rest, passthrough)
		if sub != "run" || !conversation || !reflect.DeepEqual(got, argv[2:]) || !nativeHeadless(got) {
			t.Fatalf("headless effort args changed: %q -> %s %q (conversation=%v)", argv, sub, got, conversation)
		}
	}
}
