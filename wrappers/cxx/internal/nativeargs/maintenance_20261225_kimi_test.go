package nativeargs

import "testing"

// Kimi Code 2.11.0 made -p/--prompt optional-valued and added --stdin and
// --file <file-path>. Beside one of them an option after -p is that option, so
// the file name is a value and never the refused service command it spells.
func TestKimi2110PromptSources(t *testing.T) {
	for _, tc := range []struct {
		args               []string
		prompt, file, mode string
	}{
		{args: []string{"-p", "--file", "server"}, file: "server"},
		{args: []string{"--prompt", "--file=web"}, file: "web"},
		{args: []string{"-yp", "--file", "rc"}, file: "rc"},
		{args: []string{"--file", "acp", "-p"}, file: "acp"},
		{args: []string{"-p", "--stdin", "--output-format", "stream-json"}, mode: "stream-json"},
		{args: []string{"-p", "--output-format", "stream-json", "--stdin"}, mode: "stream-json"},
		// Native consumes a command name after -p as the prompt text.
		{args: []string{"-p", "server"}, prompt: "server"},
		// Without a prompt source a dash token stays the prompt, as 2.10.0
		// reads it; 2.11.0 cannot run such argv either way.
		{args: []string{"-p", "- fix the server"}, prompt: "- fix the server"},
		{args: []string{"-p", "--resume"}, prompt: "--resume"},
		{args: []string{"-p", "-5"}, prompt: "-5"},
		{args: []string{"-p", "-"}, prompt: "-"},
		{args: []string{"--prompt=--auto"}, prompt: "--auto"},
	} {
		if got := UnsupportedService("kimi", tc.args); got != "" {
			t.Fatalf("%q refused as %q", tc.args, got)
		}
		if cmd, _ := Command("kimi", tc.args); cmd != "" {
			t.Fatalf("%q parsed command %q", tc.args, cmd)
		}
		if !Has("kimi", tc.args, "--prompt") {
			t.Fatalf("%q: prompt mode lost", tc.args)
		}
		for name, want := range map[string]string{"--prompt": tc.prompt, "--file": tc.file, "--output-format": tc.mode} {
			if got := Value("kimi", tc.args, name); got != want {
				t.Fatalf("%q: %s=%q want %q", tc.args, name, got, want)
			}
		}
	}
	// --stdin is a flag: a following command is still a command.
	if got := UnsupportedService("kimi", []string{"-p", "--stdin", "server"}); got != "server" {
		t.Fatalf("--stdin swallowed the command: %q", got)
	}
	// An option after -p beside a source is that option: no refusal hides there.
	if got := UnsupportedService("kimi", []string{"-p", "--environment", "x", "--stdin"}); got != "--environment" {
		t.Fatalf("environment hidden behind -p: %q", got)
	}
	// The scope walk reads the same way when the source comes later.
	later := []string{"-p", "--model", "web", "--stdin"}
	if cmd, _ := Command("kimi", later); cmd != "" || Value("kimi", later, "--model") != "web" {
		t.Fatalf("model value became command %q", cmd)
	}
	if _, _, end := Option("kimi", []string{"-p", "--", "server"}, 0); end != 0 {
		t.Fatalf("-p consumed the terminator: %d", end)
	}
}

func TestKimi2110DoctorPath(t *testing.T) {
	args := []string{"doctor", "path", "--fix", "server"}
	if name, _, end := Option("kimi", args, 2); name != "--fix" || end != 2 {
		t.Fatalf("name=%q end=%d", name, end)
	}
	if got := UnsupportedService("kimi", args); got != "" {
		t.Fatalf("doctor path argument refused as %q", got)
	}
}

// Session and identity options after -p are read the same way as the model.
func TestKimi2110PromptSourceKeepsSessionIdentity(t *testing.T) {
	for _, args := range [][]string{
		{"-p", "-S", "session_1", "--stdin"},
		{"-p", "--resume", "session_1", "--file", "task.md"},
		{"--prompt", "--session=session_1", "--stdin"},
	} {
		if !Resumed("kimi", args) || Value("kimi", args, "--session") != "session_1" {
			t.Fatalf("%q: session lost", args)
		}
	}
	if !Resumed("kimi", []string{"-p", "-c", "--stdin"}) {
		t.Fatal("continue lost")
	}
	if got := Value("kimi", []string{"-p", "--agent", "server", "--stdin"}, "--agent"); got != "server" {
		t.Fatalf("agent=%q", got)
	}
	// Without a source, 2.10.0 reads the token as the prompt.
	if Resumed("kimi", []string{"-p", "-S"}) || Value("kimi", []string{"-p", "-S"}, "--prompt") != "-S" {
		t.Fatal("prompt became a session option")
	}
}
