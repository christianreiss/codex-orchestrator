package claude

import (
	"strings"
	"testing"
)

// Claude Code 2.1.358 has three hidden root options with a value:
// --checkout-stand-in <checkout-and-folder...> (variadic),
// --lead-shell-folder <path> and --tree-ready-file <file>. A value spelled like
// a subcommand, service or background flag must stay a value.
func TestClaudeNativeRootValueOptions2358KeepValuesOpaque(t *testing.T) {
	for _, tc := range []struct {
		args []string
		end  int
	}{
		{[]string{"--checkout-stand-in", "auth", "daemon", "attach", "--verbose"}, 3},
		{[]string{"--checkout-stand-in", "--bg", "--verbose"}, 1},
		{[]string{"--checkout-stand-in=auth", "daemon", "--verbose"}, 1},
		{[]string{"--lead-shell-folder", "auth", "status"}, 1},
		{[]string{"--lead-shell-folder=auth", "status"}, 0},
		{[]string{"--tree-ready-file", "daemon", "p"}, 1},
		{[]string{"--tree-ready-file=daemon", "p"}, 0},
	} {
		if got := NativeOptionValueEnd(tc.args, 0); got != tc.end {
			t.Errorf("%q: value end = %d, want %d", tc.args, got, tc.end)
		}
	}
	for _, args := range [][]string{
		{"--checkout-stand-in", "auth", "login"},
		{"--lead-shell-folder", "daemon", "p"},
		{"--tree-ready-file", "attach", "p"},
	} {
		if at, ok := NativeSubcommandIndex(args); ok {
			t.Errorf("%q: value became subcommand %q at %d", args, args[at], at)
		}
		if got := UnsupportedNativeService(args); got != "" {
			t.Errorf("%q: value refused as service %q", args, got)
		}
		want := strings.Join(args, " ") + " --settings managed.json"
		if got := strings.Join(injectRuntimeAuthSettings(args, "managed.json"), " "); got != want {
			t.Errorf("%q: injected %q, want %q", args, got, want)
		}
	}
}
