package claude

import (
	"strings"
	"testing"
)

// Claude Code 2.1.333 added two hidden required-value root options,
// --launch-model-request <request> and --instruction-dirs <json> (still
// present in 2.1.336). A value spelled like a subcommand or service must stay
// a value: no subcommand index, no refused service, no auth reinterpretation,
// and --settings lands after the value.
func TestClaudeNativeRootValueOptions2336KeepValuesOpaque(t *testing.T) {
	for _, flag := range []string{"--launch-model-request", "--instruction-dirs"} {
		if _, ok := claudeGlobalOptionsWithValue[flag]; !ok {
			t.Fatalf("%s missing from the required-value table", flag)
		}
		if _, ok := claudeGlobalVariadicOptions[flag]; ok {
			t.Fatalf("%s must take exactly one value", flag)
		}
	}
	for _, tc := range []struct {
		args []string
		want string
	}{
		{[]string{"--launch-model-request", "auth", "p"}, "--launch-model-request auth p --settings managed.json"},
		{[]string{"--instruction-dirs", "plugin", "p"}, "--instruction-dirs plugin p --settings managed.json"},
		{[]string{"--launch-model-request", "login", "--help"}, "--launch-model-request login --help --settings managed.json"},
		{[]string{"--instruction-dirs", "daemon", "p"}, "--instruction-dirs daemon p --settings managed.json"},
		{[]string{"--launch-model-request", "attach", "x"}, "--launch-model-request attach x --settings managed.json"},
		{[]string{"--instruction-dirs", "--bg", "p"}, "--instruction-dirs --bg p --settings managed.json"},
	} {
		if at, ok := NativeSubcommandIndex(tc.args); ok {
			t.Fatalf("%q: value became subcommand %q at %d", tc.args, tc.args[at], at)
		}
		if got := UnsupportedNativeService(tc.args); got != "" {
			t.Fatalf("%q: value refused as service %q", tc.args, got)
		}
		if isInteractiveAuthLogin(tc.args) {
			t.Fatalf("%q: value treated as interactive login", tc.args)
		}
		if got := strings.Join(injectRuntimeAuthSettings(tc.args, "managed.json"), " "); got != tc.want {
			t.Fatalf("%q: injected %q, want %q", tc.args, got, tc.want)
		}
	}
	// An equals-form value is part of the option; a real subcommand after it still counts.
	at, ok := NativeSubcommandIndex([]string{`--instruction-dirs=["a"]`, "auth", "status"})
	if !ok || at != 1 {
		t.Fatalf("subcommand after equals-form value: index %d ok=%v", at, ok)
	}
	if got := UnsupportedNativeService([]string{"--launch-model-request", "r", "attach", "x"}); got != "attach" {
		t.Fatalf("service hidden behind a value: %q", got)
	}
}
