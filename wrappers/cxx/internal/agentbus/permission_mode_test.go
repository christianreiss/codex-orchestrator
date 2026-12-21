package agentbus

import (
	"context"
	"encoding/json"
	"reflect"
	"strings"
	"testing"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
)

func TestNativeArgsWithPermissionMode(t *testing.T) {
	for _, tc := range []struct {
		name, engine, upstream, model, mode string
		want                                []string
	}{
		{
			name: "kimi default mode", engine: config.EngineKimi,
			want: []string{"kimi", "--skip-boot", "run", "--output-format", "stream-json"},
		},
		{
			name: "claude plan first turn", engine: config.EngineClaude, mode: "plan",
			want: []string{"claude", "--skip-boot", "run", "--", "-p", "--output-format", "stream-json", "--verbose", "--permission-mode", "plan"},
		},
		{
			name: "claude plan resumed turn with model", engine: config.EngineClaude, upstream: "claude-session", model: "claude-opus-5-5", mode: "plan",
			want: []string{"claude", "--skip-boot", "resume", "claude-session", "--", "-p", "--output-format", "stream-json", "--verbose", "--model", "claude-opus-5-5", "--permission-mode", "plan"},
		},
		{
			name: "grok plan resumed turn", engine: config.EngineGrok, upstream: "grok-session", mode: "plan",
			want: []string{"grok", "--skip-boot", "run", "--no-leader", "--output-format", "json", "--resume", "grok-session", "--permission-mode", "plan"},
		},
		{
			name: "codex never gets a permission flag", engine: config.EngineCodex, upstream: "codex-session", mode: "plan",
			want: []string{"codex", "--skip-boot", "run", "exec", "resume", "--json", "--skip-git-repo-check", "codex-session", "-"},
		},
		{
			name: "default mode passes no flag", engine: config.EngineClaude, upstream: "claude-session", mode: "default",
			want: []string{"claude", "--skip-boot", "resume", "claude-session", "--", "-p", "--output-format", "stream-json", "--verbose"},
		},
		{
			name: "empty mode passes no flag", engine: config.EngineGrok,
			want: []string{"grok", "--skip-boot", "run", "--no-leader", "--output-format", "json"},
		},
		{
			name: "unknown mode is never forwarded", engine: config.EngineClaude, mode: "bypassPermissions",
			want: []string{"claude", "--skip-boot", "run", "--", "-p", "--output-format", "stream-json", "--verbose"},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := nativeArgsWithPermissionMode(tc.engine, tc.upstream, tc.model, tc.mode)
			if !reflect.DeepEqual(got, tc.want) {
				t.Fatalf("nativeArgsWithPermissionMode(%q, %q, %q, %q) = %v, want %v", tc.engine, tc.upstream, tc.model, tc.mode, got, tc.want)
			}
		})
	}
}

func TestDaemonOperationDecodesPermissionMode(t *testing.T) {
	var op daemonOperation
	if err := json.Unmarshal([]byte(`{"operation_id":"o","engine":"claude","permission_mode":"plan"}`), &op); err != nil {
		t.Fatal(err)
	}
	if op.PermissionMode != "plan" {
		t.Fatalf("permission mode = %q", op.PermissionMode)
	}
}

func TestKimiHeadlessPlanIsRejectedBeforeNativeExecution(t *testing.T) {
	if err := validateHeadlessPermissionMode("kimi", "plan"); err == nil {
		t.Fatal("Kimi plan constraint silently dropped")
	}
	if err := validateHeadlessPermissionMode("kimi", "default"); err != nil {
		t.Fatal(err)
	}
	delivery := &relayDelivery{Target: map[string]any{"engine": "kimi", "daemon_permission_mode": "plan"}}
	result := (&relayClient{}).runNative(context.Background(), nil, delivery, "", false)
	if result.Err == nil || !strings.Contains(result.Err.Error(), "--plan") {
		t.Fatal(result.Err)
	}
	out := runDaemonOperation(context.Background(), daemonOperation{Engine: "kimi", Cwd: t.TempDir(), Prompt: "read only", PermissionMode: "plan"})
	if out.Status != "failed" || !strings.Contains(out.Reply, "--plan") {
		t.Fatal(out)
	}
}
