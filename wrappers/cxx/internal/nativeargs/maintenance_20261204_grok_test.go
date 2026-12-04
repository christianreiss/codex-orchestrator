package nativeargs

import (
	"strings"
	"testing"
)

// Grok Build 1.0.97 split `--system-prompt <PROMPT_OR_PATH>` from
// `--system-prompt-override <PROMPT>`; 1.0.97/1.0.98 added the scoped
// `plugin marketplace add --git-ref <ref>` and `plugin marketplace list
// --format <format>`. Every value stays opaque, even when it spells a command
// or a flag.
func TestGrok1100ValueOptionsStayOpaque(t *testing.T) {
	for _, tc := range []struct {
		prefix []string
		flag   string
	}{
		{nil, "--system-prompt"},
		{nil, "--system-prompt-override"},
		{[]string{"plugin", "marketplace", "add"}, "--git-ref"},
		{[]string{"plugin", "marketplace", "list"}, "--format"},
	} {
		for _, value := range []string{"login", "logout", "doctor", "worker", "mcp", "--help", "--always-approve", "--resume"} {
			args := append(append(append([]string{}, tc.prefix...), tc.flag), value, "tail")
			at := len(tc.prefix)
			name, got, end := Option("grok", args, at)
			if name != tc.flag || got != value || end != at+1 {
				t.Fatalf("%q: name=%q value=%q end=%d", args, name, got, end)
			}
			if value[0] == '-' && Has("grok", args, value) {
				t.Fatalf("%q: value became an option", args)
			}
			if tc.prefix == nil {
				if cmd, _ := Command("grok", args); cmd != "" {
					t.Fatalf("%q: value parsed as command %q", args, cmd)
				}
				if got := UnsupportedService("grok", args); got != "" {
					t.Fatalf("%q: value refused as %q", args, got)
				}
			}
		}
	}
	// --system-prompt is no longer an alias: a reader of one never sees the other.
	if Has("grok", []string{"--system-prompt", "x"}, "--system-prompt-override") || Has("grok", []string{"--system-prompt-override", "x"}, "--system-prompt") {
		t.Fatal("--system-prompt and --system-prompt-override are still aliases")
	}
	// Outside its subcommand --git-ref is no value option, so a following word
	// keeps its meaning.
	if _, value, end := Option("grok", []string{"plugin", "install", "--git-ref", "x"}, 2); value != "" || end != 2 {
		t.Fatalf("--git-ref leaked outside plugin marketplace add: %q %d", value, end)
	}
	if err := ValidateAuth("grok", []string{"--system-prompt", "login", "login"}); err != nil {
		t.Fatalf("auth grammar with --system-prompt: %v", err)
	}
	for _, flag := range []string{"--show-thinking", "--stream-partial-output"} {
		if err := ValidateAuth("grok", []string{flag, "login"}); err != nil {
			t.Fatalf("auth grammar with %s: %v", flag, err)
		}
		if err := ValidateAuth("grok", []string{flag + "=x", "login"}); err == nil {
			t.Fatalf("%s accepted a value", flag)
		}
	}
}

// The 1.0.100 subcommand tree reaches the scoped tables through every new
// intermediate word, and an option value spelled like a child never becomes
// part of the path.
func TestGrok1100SubcommandTree(t *testing.T) {
	for _, tc := range []struct {
		args []string
		at   int
		name string
		val  string
	}{
		{[]string{"mcp", "add", "-s", "project", "login"}, 2, "--scope", "project"},
		{[]string{"mcp", "remove", "-s", "user", "x"}, 2, "--scope", "user"},
		{[]string{"plugin", "marketplace", "list", "--format", "json"}, 3, "--format", "json"},
	} {
		name, value, _ := Option("grok", tc.args, tc.at)
		if name != tc.name || value != tc.val {
			t.Fatalf("%q at %d: %q %q", tc.args, tc.at, name, value)
		}
	}
	for path, children := range map[string]string{
		"mcp":                "list-tools login enable disable doctor",
		"plugin":             "update enable disable details validate tag",
		"plugin marketplace": "update",
		"worktree db":        "rebuild stats path",
		"doctor":             "fix",
		"memory":             "clear",
	} {
		for _, child := range strings.Fields(children) {
			if !containsWord(strings.Fields(grokChildren[path]), child) {
				t.Errorf("%s lacks child %s", path, child)
			}
		}
	}
	if containsWord(strings.Fields(grokChildren["mcp"]), "get") {
		t.Error("mcp still lists the nonexistent get")
	}
}
