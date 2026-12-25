package lifecycle

import (
	"os"
	"path/filepath"
	"strings"

	"github.com/pelletier/go-toml"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/nativeargs"
)

// executeNeverApproval is the override `cdx --execute` adds so its headless
// one-shot keeps the approval semantics `codex exec` had through 0.173.
//
// Codex 0.172 exec forced `approval_policy = never` unless the resolved
// reviewer was `auto_review` (exec/src/lib.rs build_exec_config). 0.174 dropped
// that and honours the configured policy (fleet posture levels 0-3:
// `on-request`), while exec still answers every approval request itself:
// escalations come back "approval request failed", MCP tool calls "cancelled:
// interactive approval is unavailable in exec mode", and a WARNING precedes
// every run. Under `never` the model is told plainly that it cannot escalate,
// exactly as before. Neither form widens the sandbox (`sandbox_mode` is
// untouched) nor lets an unannotated MCP tool run: 0.172 denied those too.
const executeNeverApproval = `approval_policy="never"`

// executeApprovalOverride returns the `-c` pair for the wrapper's own
// `--execute`, or nil when the run must keep its configured policy:
//   - the caller chose a policy or reviewer itself (`-c approval_policy=…`,
//     `-a`, `--dangerously-bypass-approvals-and-sandbox`/`--yolo`,
//     `--approve-for-me`/`--not-so-yolo`);
//   - the effective reviewer is `auto_review` (the 0.180 `--approvals-reviewer`
//     flag, else an explicit `-c`, else the selected profile sidecar, else root
//     config.toml). 0.172 kept the configured policy there so Guardian reviews
//     the request; forcing `never` would switch it off.
//
// With no reviewer chosen anywhere the run gets `never`, although Codex 0.180
// itself would then pick automatic review for an OpenAI workspace-write session.
//
// A user-typed `cdx exec …` never reaches this: only `--execute` opts in.
func executeApprovalOverride(args []string, codexHome string) []string {
	if nativeargs.Has("codex", args, "--ask-for-approval", "--dangerously-bypass-approvals-and-sandbox", "--yolo", "--approve-for-me", "--not-so-yolo") {
		return nil
	}
	reviewer := ""
	for i := 0; i < len(args) && args[i] != "--"; i++ {
		name, value, end := nativeargs.Option("codex", args, i)
		if name == "--config" {
			key, raw, ok := strings.Cut(value, "=")
			switch strings.TrimSpace(key) {
			case "approval_policy":
				return nil
			case "approvals_reviewer":
				if ok {
					reviewer = tomlScalar(raw)
				}
			}
		}
		i = end
	}
	// Native applies the flag after every -c, whatever the order, and accepts
	// both spellings; a -c or config value knows only the underscore.
	if flag := nativeargs.Value("codex", args, "--approvals-reviewer"); flag != "" {
		reviewer = strings.ReplaceAll(flag, "-", "_")
	}
	if reviewer == "" {
		reviewer = configuredReviewer(codexHome, nativeargs.Value("codex", args, "--profile"))
	}
	if reviewer == "auto_review" || reviewer == "guardian_subagent" {
		return nil
	}
	return []string{"-c", executeNeverApproval}
}

// configuredReviewer reads `approvals_reviewer` from the profile sidecar the
// run selects, falling back to root config.toml. An unreadable file reads as
// unset, that is as no choice.
func configuredReviewer(codexHome, profile string) string {
	if codexHome == "" {
		return ""
	}
	files := []string{}
	if profile != "" && !strings.ContainsAny(profile, `/\`) && profile != "." && profile != ".." {
		files = append(files, filepath.Join(codexHome, profile+".config.toml"))
	}
	files = append(files, filepath.Join(codexHome, "config.toml"))
	for _, path := range files {
		raw, err := os.ReadFile(path)
		if err != nil {
			continue
		}
		tree, err := toml.LoadBytes(raw)
		if err != nil {
			continue
		}
		if value, ok := tree.Get("approvals_reviewer").(string); ok {
			return value
		}
	}
	return ""
}

// tomlScalar unquotes a `-c` value the way Codex reads a bare TOML string.
func tomlScalar(raw string) string {
	value := strings.TrimSpace(raw)
	if len(value) >= 2 && (value[0] == '"' || value[0] == '\'') && value[len(value)-1] == value[0] {
		return value[1 : len(value)-1]
	}
	return value
}

// codexMCPOverrider is the broker half of a launch's overrides.
type codexMCPOverrider interface {
	CodexMCPOverrides(headless bool) []string
}

// launchOverrides composes this launch's `-c` overrides, decided once so a
// launch never carries two `approval_policy` values: the `--execute` approval
// override when it applies (independent of a terminal or an agent session),
// then the broker's MCP environment. The broker's unattended granular policy
// is used only when no execute override was added.
func launchOverrides(broker codexMCPOverrider, executeOneShot, attended bool, args []string, codexHome string) []string {
	var out []string
	if executeOneShot {
		out = executeApprovalOverride(args, codexHome)
	}
	if broker != nil {
		out = append(out, broker.CodexMCPOverrides(!attended && len(out) == 0)...)
	}
	return out
}
