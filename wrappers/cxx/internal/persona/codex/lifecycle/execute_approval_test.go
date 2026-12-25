package lifecycle

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func writeCodexHome(t *testing.T, files map[string]string) string {
	t.Helper()
	home := t.TempDir()
	for name, body := range files {
		if err := os.WriteFile(filepath.Join(home, name), []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	return home
}

func TestExecuteApprovalOverride(t *testing.T) {
	never := "-c " + executeNeverApproval
	execute := func(extra ...string) []string {
		return append([]string{"exec", "--skip-git-repo-check", "summarise approval_policy=\"on-request\""}, extra...)
	}
	userRoot := map[string]string{"config.toml": "approval_policy = \"on-request\"\napprovals_reviewer = \"user\"\n"}
	autoRoot := map[string]string{"config.toml": "approval_policy = \"on-request\"\napprovals_reviewer = \"auto_review\"\n"}
	cases := []struct {
		name  string
		files map[string]string
		args  []string
		want  string
	}{
		{"no reviewer chosen keeps never", nil, execute(), never},
		{"fleet posture with user reviewer", userRoot, execute(), never},
		{"auto_review keeps Guardian on the configured policy", autoRoot, execute(), ""},
		{"legacy guardian_subagent alias", map[string]string{"config.toml": "approvals_reviewer = 'guardian_subagent'\n"}, execute(), ""},
		{"profile sidecar auto_review wins over root", map[string]string{"config.toml": userRoot["config.toml"], "review.config.toml": "approvals_reviewer = \"auto_review\"\n"}, execute("-p", "review"), ""},
		{"profile sidecar user wins over root auto_review", map[string]string{"config.toml": autoRoot["config.toml"], "review.config.toml": "approvals_reviewer = \"user\"\n"}, execute("--profile=review"), never},
		{"profile without its own reviewer falls back to root", map[string]string{"config.toml": autoRoot["config.toml"], "review.config.toml": "model = \"x\"\n"}, execute("--profile", "review"), ""},
		{"explicit reviewer override wins over files", autoRoot, execute("-c", "approvals_reviewer='user'"), never},
		{"explicit auto_review override", userRoot, execute("--config", `approvals_reviewer="auto_review"`), ""},
		{"reviewer flag auto-review", userRoot, execute("--approvals-reviewer", "auto-review"), ""},
		{"reviewer flag auto_review", userRoot, execute("--approvals-reviewer=auto_review"), ""},
		{"reviewer flag without any config", nil, execute("--approvals-reviewer", "auto-review"), ""},
		{"reviewer flag user wins over files", autoRoot, execute("--approvals-reviewer", "user"), never},
		{"reviewer flag wins over a later -c", userRoot, execute("--approvals-reviewer", "auto-review", "-c", "approvals_reviewer='user'"), ""},
		{"reviewer flag wins over an earlier -c", userRoot, execute("-c", `approvals_reviewer="auto_review"`, "--approvals-reviewer", "user"), never},
		{"reviewer flag after -- stays data", userRoot, execute("--", "--approvals-reviewer", "auto-review"), never},
		{"reviewer flag as another option's value", userRoot, execute("-m", "--approvals-reviewer", "auto-review"), never},
		{"explicit approval policy is the caller's", userRoot, execute("-c", `approval_policy="on-request"`), ""},
		{"attached explicit approval policy", userRoot, execute(`-capproval_policy="on-request"`), ""},
		{"spaced explicit approval policy", userRoot, execute("-c", ` approval_policy = "untrusted"`), ""},
		{"ask-for-approval flag", userRoot, execute("-a", "on-request"), ""},
		{"bypass flag", userRoot, execute("--dangerously-bypass-approvals-and-sandbox"), ""},
		{"yolo alias", userRoot, execute("--yolo"), ""},
		{"approve-for-me", userRoot, execute("--approve-for-me"), ""},
		{"value after -- stays data", userRoot, execute("--", "-c", `approval_policy="on-request"`), never},
		{"other -c keys do not count", userRoot, execute("-c", `model="gpt"`, "-c", `approval_policy_note="x"`), never},
		{"unreadable profile name is ignored", autoRoot, execute("-p", "../escape"), ""},
		{"malformed config reads as unset", map[string]string{"config.toml": "approvals_reviewer = \n"}, execute(), never},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			home := writeCodexHome(t, tc.files)
			if got := strings.Join(executeApprovalOverride(tc.args, home), " "); got != tc.want {
				t.Fatalf("executeApprovalOverride(%q) = %q, want %q", tc.args, got, tc.want)
			}
		})
	}
	if got := executeApprovalOverride([]string{"exec", "x"}, ""); strings.Join(got, " ") != never {
		t.Fatalf("no Codex home: %q", got)
	}
}

type fakeBroker struct{ headless []bool }

func (b *fakeBroker) CodexMCPOverrides(headless bool) []string {
	b.headless = append(b.headless, headless)
	if headless {
		return []string{"-c", "approval_policy={granular={}}", "-c", "mcp_servers.cxx-agent.env={}"}
	}
	return []string{"-c", "mcp_servers.cxx-agent.env={}"}
}

func TestLaunchOverridesDecidesApprovalOnce(t *testing.T) {
	user := writeCodexHome(t, map[string]string{"config.toml": "approvals_reviewer = \"user\"\n"})
	auto := writeCodexHome(t, map[string]string{"config.toml": "approvals_reviewer = \"auto_review\"\n"})
	args := []string{"exec", "--skip-git-repo-check", "prompt"}
	never := "-c " + executeNeverApproval
	cases := []struct {
		name           string
		withBroker     bool
		executeOneShot bool
		attended       bool
		home           string
		want           string
		wantHeadless   []bool
	}{
		{"--execute on a TTY with a session", true, true, true, user, never + " -c mcp_servers.cxx-agent.env={}", []bool{false}},
		{"--execute without a TTY replaces the broker's granular policy", true, true, false, user, never + " -c mcp_servers.cxx-agent.env={}", []bool{false}},
		{"--execute without an agent session", false, true, false, user, never, nil},
		{"--execute under auto_review keeps the broker's unattended policy", true, true, false, auto, "-c approval_policy={granular={}} -c mcp_servers.cxx-agent.env={}", []bool{true}},
		{"--execute under auto_review on a TTY adds nothing", false, true, true, auto, "", nil},
		{"user-typed exec keeps native behaviour on a TTY", true, false, true, user, "-c mcp_servers.cxx-agent.env={}", []bool{false}},
		{"unattended peer delivery keeps the broker's granular policy", true, false, false, user, "-c approval_policy={granular={}} -c mcp_servers.cxx-agent.env={}", []bool{true}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			fake := &fakeBroker{}
			var broker codexMCPOverrider
			if tc.withBroker {
				broker = fake
			}
			got := launchOverrides(broker, tc.executeOneShot, tc.attended, args, tc.home)
			if joined := strings.Join(got, " "); joined != tc.want {
				t.Fatalf("launchOverrides = %q, want %q", joined, tc.want)
			}
			if strings.Count(strings.Join(got, " "), "approval_policy") > 1 {
				t.Fatalf("two approval policies: %q", got)
			}
			if fmtBools(fake.headless) != fmtBools(tc.wantHeadless) {
				t.Fatalf("broker headless = %v, want %v", fake.headless, tc.wantHeadless)
			}
		})
	}
	// The override lands after `exec`, before the caller's own arguments.
	inserted := insertCodexOverrides([]string{"exec", "--skip-git-repo-check", "prompt", "-c", "x=1"}, launchOverrides(nil, true, true, args, user))
	if got := strings.Join(inserted, " "); got != "exec "+never+" --skip-git-repo-check prompt -c x=1" {
		t.Fatalf("inserted argv = %q", got)
	}
}

func fmtBools(values []bool) string {
	parts := make([]string, len(values))
	for i, v := range values {
		if v {
			parts[i] = "true"
		} else {
			parts[i] = "false"
		}
	}
	return "[" + strings.Join(parts, " ") + "]"
}
