package claude

import (
	"strings"
	"testing"
)

// Claude Code 2.1.336: --routine starts a background session like --bg, the
// hidden remote-control-only-plugins and self-hosted-agent-proxy commands are
// long-lived services, and --desktop hands the session to Claude Desktop. None
// can inherit the managed overlay, account lease or session identity.
func TestRoutineDesktopAndHiddenServicesAreRefused(t *testing.T) {
	for _, tc := range []struct {
		args []string
		want string
	}{
		{[]string{"--routine", "nightly"}, "--routine"},
		{[]string{"--routine=nightly"}, "--routine"},
		{[]string{"-p", "hi", "--routine", "x"}, "--routine"},
		{[]string{"prompt", "--routine", "x"}, "--routine"},
		// Background preprocessing precedes help, as for --bg.
		{[]string{"--routine", "x", "--help"}, "--routine"},
		{[]string{"--routine", "--help"}, "--routine"},
		{[]string{"remote-control-only-plugins", "p"}, "remote-control-only-plugins"},
		{[]string{"--model", "opus", "remote-control-only-plugins", "p"}, "remote-control-only-plugins"},
		{[]string{"self-hosted-agent-proxy", "run"}, "self-hosted-agent-proxy"},
		{[]string{"--desktop"}, "--desktop"},
		{[]string{"--continue", "--desktop"}, "--desktop"},
		{[]string{"--resume", "abc", "--desktop"}, "--desktop"},
		{[]string{"--model", "opus", "--desktop"}, "--desktop"},
		// Allowed forms: values, help, literals and subcommand options stay opaque.
		{[]string{"--model", "--routine"}, ""},
		{[]string{"--append-system-prompt", "--desktop"}, ""},
		{[]string{"--system-prompt", "remote-control-only-plugins"}, ""},
		{[]string{"--", "--routine", "x"}, ""},
		{[]string{"--", "--desktop"}, ""},
		{[]string{"--desktop", "--help"}, ""},
		{[]string{"remote-control-only-plugins", "--help"}, ""},
		{[]string{"self-hosted-agent-proxy", "--help"}, ""},
		{[]string{"plugin", "list", "--desktop"}, ""},
		{[]string{"mcp", "list", "--routine", "x"}, "--routine"},
	} {
		if got := UnsupportedNativeService(tc.args); got != tc.want {
			t.Errorf("%q: got %q want %q", tc.args, got, tc.want)
		}
	}
}

func TestDesktopRefusalMessage(t *testing.T) {
	_, _, _, err := prepareRuntimeAuthSettingsFile([]string{"--desktop"}, "claude")
	if err == nil || !strings.Contains(err.Error(), "Claude Desktop") || !strings.Contains(err.Error(), "cannot inherit managed authentication/settings") {
		t.Fatalf("unexpected error: %v", err)
	}
	_, _, _, err = prepareRuntimeAuthSettingsFile([]string{"--routine", "x"}, "claude")
	if err == nil || !strings.Contains(err.Error(), "--routine cannot inherit managed authentication/settings") {
		t.Fatalf("unexpected error: %v", err)
	}
}
