package claudeapp

import (
	"reflect"
	"testing"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/agentbus"
)

// A headless turn (host daemon, Fleet Advisor, bus worker) launches
// `cxx claude <HeadlessArgs>`. Every native option must survive the clx flag
// grammar: before "--", --verbose was taken as the wrapper's debug flag, and
// Claude refused `-p --output-format stream-json` without it, exiting 1 on
// every advisor turn (feedback 1f49125e).
func TestHeadlessArgsReachClaudeIntact(t *testing.T) {
	t.Setenv("CLAUDE_DEBUG", "")
	native := []string{"-p", "--output-format", "stream-json", "--verbose", "--model", "claude-haiku-5-5", "--effort", "high", "--permission-mode", "plan"}
	for _, tc := range []struct {
		upstream string
		sub      string
		want     []string
	}{
		{"", "run", native},
		{"native-session", "resume", append([]string{"--resume", "native-session"}, native...)},
	} {
		args := agentbus.HeadlessArgs("claude", tc.upstream, "claude-haiku-5-5", "plan", "high")
		if len(args) == 0 || args[0] != "claude" {
			t.Fatalf("persona missing: %q", args)
		}
		f, positional, passthrough := parseFlags(args[1:])
		if f.debug || !f.skipBoot || f.resumeFlag || f.continueSession || f.configPath != "" {
			t.Fatalf("wrapper consumed a native flag: %+v", f)
		}
		sub, subArgs := resolveCommand(f, positional)
		if sub != tc.sub {
			t.Fatalf("sub=%q want %q (positional %q)", sub, tc.sub, positional)
		}
		extra := append(append([]string{}, subArgs...), passthrough...)
		if sub == "resume" {
			extra = resumeArgs(subArgs, passthrough)
		}
		if !reflect.DeepEqual(extra, tc.want) {
			t.Fatalf("native argv %q, want %q", extra, tc.want)
		}
	}
}
