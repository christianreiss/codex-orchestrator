package kimi

import (
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strings"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/terminalui"
	"github.com/pelletier/go-toml"
)

// managedPolicyRoot is Kimi Code 2.9.0's organization-managed scope
// (managedPolicyService.ts resolveManagedRoot). It is fixed per OS, outranks
// user config and env, and is owned by the OS administrator: ckx only reads it.
var managedPolicyRoot = func() string {
	if runtime.GOOS == "darwin" {
		return "/Library/Application Support/Kimi/Code"
	}
	return "/etc/kimi/code"
}

// The fleet's own MCP servers in mcp.json and the hook events Configure writes.
var (
	fleetMCPServers = []string{"ckx", "cxx-agent"}
	fleetHookEvents = []string{"UserPromptSubmit", "Stop", "SessionStart", "TurnStarted", "PreToolUse", "PostToolUse", "PostToolUseFailure", "PermissionRequest", "PermissionResult", "StopFailure", "Interrupt", "SessionEnd"}
)

// managedPolicyCheck reports the managed scope and warns when policy.toml can
// switch off the fleet receiver hooks or MCP servers, which live in the user
// layer. It never writes there.
func managedPolicyCheck(root string) (string, terminalui.Tone, string) {
	const label = "Org policy"
	entries, err := os.ReadDir(root)
	if errors.Is(err, os.ErrNotExist) {
		return label, terminalui.ToneOK, "none (" + root + " absent)"
	}
	if err != nil {
		return label, terminalui.ToneWarn, root + " unreadable: " + err.Error()
	}
	names := make([]string, 0, len(entries))
	for _, entry := range entries {
		names = append(names, entry.Name())
	}
	present := root + " present (" + strings.Join(names, ", ") + "; OS-admin owned, outranks fleet config)"
	raw, err := os.ReadFile(filepath.Join(root, "policy.toml"))
	if errors.Is(err, os.ErrNotExist) {
		return label, terminalui.ToneOK, present
	}
	if err != nil {
		return label, terminalui.ToneWarn, present + "; policy.toml unreadable: " + err.Error()
	}
	tree, err := toml.LoadBytes(raw)
	if err != nil {
		return label, terminalui.ToneWarn, present + "; policy.toml does not parse: " + err.Error()
	}
	var blocked []string
	if tree.Get("hooks.allow_managed_only") == true {
		blocked = append(blocked, "hooks.allow_managed_only drops the fleet receiver hooks")
	}
	if disabled := policyStrings(tree.Get("hooks.disabled")); len(disabled) > 0 {
		var hit []string
		for _, event := range fleetHookEvents {
			if slices.Contains(disabled, event) {
				hit = append(hit, event)
			}
		}
		if len(hit) > 0 {
			blocked = append(blocked, "hooks.disabled turns off "+strings.Join(hit, ", "))
		}
	}
	if tree.Get("mcp.allow_managed_only") == true {
		blocked = append(blocked, "mcp.allow_managed_only drops "+strings.Join(fleetMCPServers, " and "))
	} else {
		denied, allowed := policyStrings(tree.Get("mcp.denied_servers")), tree.Get("mcp.allowed_servers")
		for _, server := range fleetMCPServers {
			if policyMatches(server, denied) || (allowed != nil && !policyMatches(server, policyStrings(allowed))) {
				blocked = append(blocked, "mcp server policy excludes "+server)
			}
		}
	}
	if len(blocked) > 0 {
		return label, terminalui.ToneWarn, present + "; " + strings.Join(blocked, "; ")
	}
	return label, terminalui.ToneOK, present
}

func policyStrings(value any) []string {
	items, _ := value.([]any)
	out := make([]string, 0, len(items))
	for _, item := range items {
		if text, ok := item.(string); ok {
			out = append(out, text)
		}
	}
	return out
}

// policyMatches mirrors Kimi's matchesPattern: exact, or `*` as a wildcard.
func policyMatches(value string, patterns []string) bool {
	for _, pattern := range patterns {
		if !strings.Contains(pattern, "*") {
			if value == pattern {
				return true
			}
			continue
		}
		parts := strings.Split(pattern, "*")
		for i, part := range parts {
			parts[i] = regexp.QuoteMeta(part)
		}
		if regexp.MustCompile("^" + strings.Join(parts, ".*") + "$").MatchString(value) {
			return true
		}
	}
	return false
}
