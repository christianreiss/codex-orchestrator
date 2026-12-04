package nativeargs

import "testing"

// Codex 0.174 added zero-arity --cloud and --env <ENV_ID> to the root, resume,
// fork and agents scopes (Codex Cloud chats). A Cloud launch is refused; a
// value or prompt spelled --cloud stays data.
func TestCodex0174CloudIsRefusedButValuesStayData(t *testing.T) {
	for _, args := range [][]string{
		{"--cloud"},
		{"--cloud", "prompt"},
		{"--cloud", "--env", "env_1"},
		{"--env", "env_1", "--cloud"},
		{"-m", "gpt", "--cloud"},
		{"resume", "--cloud", "--last"},
		{"resume", "--cloud"},
		{"fork", "--cloud", "--last"},
		{"-c", "tui.theme=x", "--cloud"},
	} {
		if got := UnsupportedService("codex", args); got != "--cloud" {
			t.Fatalf("%q: refusal %q", args, got)
		}
	}
	if got := UnsupportedService("codex", []string{"agents", "--cloud"}); got != "agents" {
		t.Fatalf("agents keeps its own refusal: %q", got)
	}
	for _, args := range [][]string{
		{"-m", "--cloud", "prompt"},
		{"--env", "--cloud"},
		{"resume", "-m", "--cloud", "--last"},
		{"exec", "-c", "--cloud", "prompt"},
		{"exec", "--", "--cloud"},
		{"--", "--cloud"},
		{"mcp", "add", "--env", "--cloud", "srv", "--", "cmd"},
		{"mcp", "add", "--env", "A=B", "srv", "--", "cmd"},
		{"--env", "env_1"},
		{"prompt mentioning --cloud"},
	} {
		if got := UnsupportedService("codex", args); got != "" {
			t.Fatalf("%q: opaque data refused as %q", args, got)
		}
	}
	// --env stays a required-value option so its value is never a command.
	if name, value, end := Option("codex", []string{"resume", "--env", "login"}, 1); name != "--env" || value != "login" || end != 2 {
		t.Fatalf("--env: %q %q %d", name, value, end)
	}
	if command, _ := Command("codex", []string{"--env", "resume", "--cloud"}); command != "" && command != "--cloud" {
		t.Fatalf("--env value became the command: %q", command)
	}
}
