//go:build !windows

package agentbus

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"sort"
	"strings"
	"testing"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
)

// A pinned effort travels the way each CLI takes one per invocation: Codex as
// a root `-c model_reasoning_effort=…` (never the wrapper's --config), Claude
// as --effort, Grok as --reasoning-effort. Kimi has no flag (headlessEffortEnv).
// Without an effort every argv is byte-identical to the pre-effort contract.
func TestNativeArgsWithEffort(t *testing.T) {
	for _, tc := range []struct {
		name, engine, upstream, model, mode, effort string
		want                                        []string
	}{
		{
			name: "codex new turn", engine: config.EngineCodex, model: "gpt-fixture", effort: "xhigh",
			want: []string{"codex", "--skip-boot", "run", "--model", "gpt-fixture", "-c", "model_reasoning_effort=xhigh", "exec", "--json", "--skip-git-repo-check", "-"},
		},
		{
			name: "codex resumed turn without model", engine: config.EngineCodex, upstream: "codex-session", effort: "high",
			want: []string{"codex", "--skip-boot", "run", "-c", "model_reasoning_effort=high", "exec", "resume", "--json", "--skip-git-repo-check", "codex-session", "-"},
		},
		{
			name: "claude resumed plan turn", engine: config.EngineClaude, upstream: "claude-session", model: "claude-opus-5-5", mode: "plan", effort: "max",
			want: []string{"claude", "--skip-boot", "resume", "claude-session", "--", "-p", "--output-format", "stream-json", "--verbose", "--model", "claude-opus-5-5", "--effort", "max", "--permission-mode", "plan"},
		},
		{
			name: "claude new turn", engine: config.EngineClaude, effort: " High ",
			want: []string{"claude", "--skip-boot", "run", "--", "-p", "--output-format", "stream-json", "--verbose", "--effort", "high"},
		},
		{
			name: "grok resumed turn", engine: config.EngineGrok, upstream: "grok-session", model: "grok-fixture", effort: "high",
			want: []string{"grok", "--skip-boot", "run", "--no-leader", "--output-format", "json", "--model", "grok-fixture", "--reasoning-effort", "high", "--resume", "grok-session"},
		},
		{
			name: "kimi has no effort flag", engine: config.EngineKimi, upstream: testKimiID, model: "kimi-fixture", effort: "high",
			want: []string{"kimi", "--skip-boot", "run", "--output-format", "stream-json", "-m", "kimi-fixture", "-S", testKimiID},
		},
		{
			name: "empty effort is the old contract", engine: config.EngineCodex, upstream: "codex-session",
			want: []string{"codex", "--skip-boot", "run", "exec", "resume", "--json", "--skip-git-repo-check", "codex-session", "-"},
		},
		{
			name: "an option-like effort is never forwarded", engine: config.EngineClaude, effort: "--dangerously-skip-permissions",
			want: []string{"claude", "--skip-boot", "run", "--", "-p", "--output-format", "stream-json", "--verbose"},
		},
		{
			name: "a toml-like effort is never forwarded", engine: config.EngineCodex, effort: `high"\nsandbox_mode="danger-full-access`,
			want: []string{"codex", "--skip-boot", "run", "exec", "--json", "--skip-git-repo-check", "-"},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := nativeArgsWithPermissionMode(tc.engine, tc.upstream, tc.model, tc.mode, tc.effort)
			if !reflect.DeepEqual(got, tc.want) {
				t.Fatalf("nativeArgsWithPermissionMode(%q, %q, %q, %q, %q) = %q, want %q", tc.engine, tc.upstream, tc.model, tc.mode, tc.effort, got, tc.want)
			}
			if tc.effort == "" && !reflect.DeepEqual(got, nativeArgsWithPermissionMode(tc.engine, tc.upstream, tc.model, tc.mode)) {
				t.Fatal("empty effort changed the argv")
			}
		})
	}
}

func TestHeadlessEffortEnvIsKimiOnlyAndValidated(t *testing.T) {
	for _, tc := range []struct {
		engine, effort string
		want           []string
	}{
		{config.EngineKimi, "max", []string{"CKX_LAUNCH_EFFORT=max"}},
		{config.EngineKimi, "LOW", []string{"CKX_LAUNCH_EFFORT=low"}},
		// Kimi's runtime refuses these and would fail the turn.
		{config.EngineKimi, "medium", nil},
		{config.EngineKimi, "xhigh", nil},
		{config.EngineKimi, "", nil},
		{config.EngineClaude, "high", nil},
		{config.EngineCodex, "high", nil},
		{config.EngineGrok, "high", nil},
	} {
		if got := headlessEffortEnv(tc.engine, tc.effort); !reflect.DeepEqual(got, tc.want) {
			t.Fatalf("headlessEffortEnv(%q, %q) = %q, want %q", tc.engine, tc.effort, got, tc.want)
		}
	}
}

func TestDaemonOperationDecodesEffort(t *testing.T) {
	var op daemonOperation
	if err := json.Unmarshal([]byte(`{"operation_id":"o","engine":"claude","model":"m","effort":"xhigh"}`), &op); err != nil {
		t.Fatal(err)
	}
	if op.Effort != "xhigh" || op.Model != "m" {
		t.Fatalf("op = %+v", op)
	}
	raw, err := json.Marshal(daemonOperation{ID: "o"})
	if err != nil || strings.Contains(string(raw), `"effort"`) {
		t.Fatalf("empty effort must be omitted: %s %v", raw, err)
	}
	if daemonEffortVersion != 1 {
		t.Fatal("effort_version capability changed")
	}
}

// Both launch paths of a pinned daemon session apply its effort: the daemon
// offer's `effort` field and a bus delivery's `daemon_effort` target.
func TestDaemonAndBusTurnsPassThePinnedEffort(t *testing.T) {
	oldStart, oldExecutable := startNativeCommand, daemonExecutable
	t.Cleanup(func() { startNativeCommand, daemonExecutable = oldStart, oldExecutable })
	read := func(out string) (args []string, env map[string]string) {
		t.Helper()
		paths, _ := filepath.Glob(filepath.Join(out, "arg.*"))
		sort.Strings(paths)
		for _, path := range paths {
			raw, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			args = append(args, string(raw))
		}
		raw, err := os.ReadFile(filepath.Join(out, "env"))
		if err != nil {
			t.Fatalf("native fixture did not run: %v", err)
		}
		env = map[string]string{}
		for _, line := range strings.Split(string(raw), "\n") {
			if key, value, ok := strings.Cut(line, "="); ok {
				env[key] = value
			}
		}
		return args, env
	}
	for _, tc := range []struct {
		engine, effort, flag, envValue string
	}{
		{config.EngineCodex, "high", "model_reasoning_effort=high", ""},
		{config.EngineClaude, "max", "--effort", ""},
		{config.EngineGrok, "high", "--reasoning-effort", ""},
		{config.EngineKimi, "max", "", "max"},
	} {
		headlessStores(t)
		t.Setenv("CKX_LAUNCH_EFFORT", "")
		for _, path := range []string{"daemon", "bus"} {
			script, out := headlessProbe(t)
			daemonExecutable = func() (string, error) { return script, nil }
			startNativeCommand = func(cmd *exec.Cmd) error { cmd.Path = script; return cmd.Start() }
			cwd := t.TempDir()
			if path == "daemon" {
				runDaemonOperation(context.Background(), daemonOperation{ID: "operation", Claim: "claim", Engine: tc.engine, Cwd: cwd, Prompt: "do it", Title: "title", Effort: tc.effort})
			} else {
				target := map[string]any{"engine": tc.engine, "cwd": cwd, "address": "agent:target", "binding_generation": float64(3), "daemon_session_id": "daemon-session", "daemon_effort": tc.effort}
				d := &relayDelivery{MessageID: "message", ClaimID: "claim", Kind: "request", Content: "do it", Target: target}
				(&relayClient{}).runNative(context.Background(), &config.Config{Engine: tc.engine}, d, "", true)
			}
			args, env := read(out)
			joined := strings.Join(args, " ")
			if tc.flag != "" && !strings.Contains(joined, tc.flag+" ") && !strings.HasSuffix(joined, tc.flag) {
				t.Fatalf("%s %s: effort flag %q missing from %q", path, tc.engine, tc.flag, args)
			}
			if tc.flag != "" && !strings.Contains(joined, tc.effort) {
				t.Fatalf("%s %s: effort %q missing from %q", path, tc.engine, tc.effort, args)
			}
			if env["CKX_LAUNCH_EFFORT"] != tc.envValue {
				t.Fatalf("%s %s: CKX_LAUNCH_EFFORT=%q, want %q", path, tc.engine, env["CKX_LAUNCH_EFFORT"], tc.envValue)
			}
		}
	}
}

func TestTruncateDaemonReplyKeepsTheVerdictAtTheEnd(t *testing.T) {
	short := "answer"
	if truncateDaemonReply(short) != short {
		t.Fatal("a short reply changed")
	}
	long := strings.Repeat("a", daemonReplyMaxRunes) + "\n```json\n{\"verdict\":\"agree\"}\n```"
	got := truncateDaemonReply(long)
	if n := len([]rune(got)); n > daemonReplyMaxRunes+200 {
		t.Fatalf("truncated reply has %d runes", n)
	}
	if !strings.HasSuffix(got, "{\"verdict\":\"agree\"}\n```") || !strings.Contains(got, "[Remote result truncated; the end follows.") {
		t.Fatalf("verdict block lost: %q", got[len(got)-200:])
	}
}
