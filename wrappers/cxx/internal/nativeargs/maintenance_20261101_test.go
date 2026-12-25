package nativeargs

import (
	"encoding/json"
	"os"
	"os/exec"
	"regexp"
	"strings"
	"testing"
)

type grokHelpCorpus struct {
	Version  string `json:"version"`
	Commands []struct {
		Path []string `json:"path"`
		Help string   `json:"help"`
	} `json:"commands"`
}

// grokCorpora are the pinned complete native help trees, oldest first. 1.0.100
// adds `mcp list-tools` and `mcp login` (1.0.94) to the 84 paths of 1.0.70;
// 1.0.116 adds the root `--fork [<SESSION_ID_OR_TITLE>]` (1.0.113).
func grokCorpora(t *testing.T) []grokHelpCorpus {
	t.Helper()
	var corpora []grokHelpCorpus
	for _, pin := range []struct {
		version string
		paths   int
	}{{"1.0.70", 84}, {"1.0.100", 86}, {"1.0.116", 86}} {
		data, err := os.ReadFile("testdata/grok-" + pin.version + "-help.json")
		if err != nil {
			t.Fatal(err)
		}
		var corpus grokHelpCorpus
		if err := json.Unmarshal(data, &corpus); err != nil {
			t.Fatal(err)
		}
		if corpus.Version != pin.version || len(corpus.Commands) != pin.paths {
			t.Fatalf("incomplete pinned native help corpus %s", pin.version)
		}
		corpora = append(corpora, corpus)
	}
	return corpora
}

// grokCorpusFor picks the newest pinned corpus whose release is not newer
// than the native version, so an oracle never asks a binary for a command
// it predates.
func grokCorpusFor(t *testing.T, native string) grokHelpCorpus {
	t.Helper()
	corpora := grokCorpora(t)
	selected := corpora[0]
	for _, corpus := range corpora[1:] {
		if grokVersionAtLeast(native, corpus.Version) {
			selected = corpus
		}
	}
	return selected
}

func grokVersionAtLeast(version, minimum string) bool {
	parse := func(value string) (out [3]int) {
		for i, part := range strings.SplitN(value, ".", 3) {
			n := 0
			for _, r := range part {
				if r < '0' || r > '9' {
					break
				}
				n = n*10 + int(r-'0')
			}
			out[i] = n
		}
		return out
	}
	a, b := parse(version), parse(minimum)
	for i := range a {
		if a[i] != b[i] {
			return a[i] > b[i]
		}
	}
	return true
}

var grokValueHelp = regexp.MustCompile(`^\s*(?:(-[A-Za-z]), )?(--[A-Za-z][A-Za-z0-9_-]*) (\[?)<[^>]+>\]?`)

func assertGrokHelpValues(t *testing.T, path []string, help string) {
	t.Helper()
	for _, line := range strings.Split(help, "\n") {
		match := grokValueHelp.FindStringSubmatch(line)
		if match == nil {
			continue
		}
		short, long, isOptional := match[1], match[2], match[3] == "["
		// The 1.0.70 help declares `--single <PROMPT>` (required); 1.0.91+ declares
		// `[PROMPT]`. The table deliberately models the optional superset: they only
		// differ for a next token that starts with `-`, a native error before 1.0.91.
		if long == "--single" {
			isOptional = true
		}
		for _, flag := range []string{long, short} {
			if flag == "" {
				continue
			}
			sentinelArgs := append(append([]string{}, path...), flag, "--", "--help")
			_, sentinelValue, sentinelEnd := Option("grok", sentinelArgs, len(path))
			if sentinelValue != "" || sentinelEnd != len(path) || Has("grok", sentinelArgs, "--help") {
				t.Errorf("%q %s crossed sentinel", path, flag)
			}
			for _, value := range []string{"first", "-", "--help", "--version", "login", "worker", "stdio", "--resume"} {
				args := append(append([]string{}, path...), flag, value)
				name, got, end := Option("grok", args, len(path))
				// Optional values stop before an actual flag. Required values
				// stay opaque even when native later rejects their syntax.
				consumes := !isOptional || !strings.HasPrefix(value, "-") || value == "-"
				wantEnd := len(path)
				if consumes {
					wantEnd++
				}
				if end != wantEnd || (consumes && got != value) {
					t.Errorf("%q %s %q => %s %q end=%d want=%d", path, flag, value, name, got, end, wantEnd)
				}
				inlineFlag := flag + "=" + value
				if flag == short {
					inlineFlag = flag + value
				}
				inlineArgs := append(append([]string{}, path...), inlineFlag, "tail")
				_, inlineValue, inlineEnd := Option("grok", inlineArgs, len(path))
				if inlineValue != value || inlineEnd != len(path) {
					t.Errorf("%q inline %s => %q end=%d", path, inlineFlag, inlineValue, inlineEnd)
				}
				if flag == long && name != long {
					t.Errorf("%q %s canonical name %s", path, flag, name)
				}
				if consumes && value != long && (value == "--help" || value == "--version" || value == "--resume") && Has("grok", args, value) {
					t.Errorf("%q %s value %s became a flag", path, flag, value)
				}
			}
		}
	}
}

func TestGrokCompleteValueOptionCorpus(t *testing.T) {
	for _, corpus := range grokCorpora(t) {
		for _, command := range corpus.Commands {
			assertGrokHelpValues(t, command.Path, command.Help)
		}
	}
}

func TestGrokContextualAliasesAndArity(t *testing.T) {
	for _, tc := range []struct {
		args        []string
		at          int
		name, value string
		end         int
	}{
		{[]string{"-s", "root-id", "mcp", "add", "-s", "project", "name"}, 0, "--session-id", "root-id", 1},
		{[]string{"-s", "root-id", "mcp", "add", "-s", "project", "name"}, 4, "--scope", "project", 5},
		{[]string{"mcp", "--debug-file", "add", "remove", "-sproject", "name"}, 4, "--scope", "project", 4},
		{[]string{"hello", "mcp", "add", "-tsse", "name"}, 3, "--transport", "sse", 3},
		{[]string{"worker", "controller", "--pool", "--help"}, 2, "--pool", "--help", 3},
		{[]string{"leader", "worker", "controller", "--pool", "--help"}, 3, "--pool", "--help", 4},
		{[]string{"worker", "start", "--pool", "--help"}, 2, "--pool", "", 2},
		{[]string{"update", "--version", "--help"}, 1, "--version", "--help", 2},
		{[]string{"export", "-c", "id"}, 1, "--clipboard", "", 1},
		{[]string{"sessions", "list", "-n", "--help"}, 2, "--limit", "--help", 3},
	} {
		name, value, end := Option("grok", tc.args, tc.at)
		if name != tc.name || value != tc.value || end != tc.end {
			t.Errorf("%q => %s %q %d", tc.args, name, value, end)
		}
	}
	if Resumed("grok", []string{"export", "-c", "id"}) {
		t.Fatal("clipboard alias became a continued session")
	}
	if Value("grok", []string{"mcp", "add", "-s", "project", "name"}, "--session-id") != "" {
		t.Fatal("MCP scope became session identity")
	}
	if !Has("grok", []string{"mcp", "remove", "-sproject", "name"}, "--scope") {
		t.Fatal("attached scope alias lost")
	}
	if Has("grok", []string{"mcp", "add", "--header", "--resume", "name"}, "--resume") {
		t.Fatal("header became session recovery")
	}
}

func TestCodexDaemonUtilitiesRequireManagedAdapter(t *testing.T) {
	for _, command := range []string{"queue", "archive", "unarchive", "delete"} {
		if got := UnsupportedService("codex", []string{command}); got != command {
			t.Errorf("%s => %q", command, got)
		}
		for _, args := range [][]string{{"--model", command}, {"--image", command, "more.png"}, {"exec", "--", command}, {"--", command}} {
			if got := UnsupportedService("codex", args); got != "" {
				t.Errorf("opaque %q became %s", args, got)
			}
		}
	}
	for _, value := range []string{"--resume", "agents", "--remote", "--help"} {
		args := []string{"queue", "--thread", "id", "--message", value}
		if got := Value("codex", args, "--message"); got != value {
			t.Fatal("queue message changed")
		}
		if Has("codex", args, value) {
			t.Errorf("queue message %s became a flag", value)
		}
	}
}

// Opt-in compares every value-taking option of the current native subcommand
// help against the wrapper corpus without running any native service or login.
func TestGrokValueOptionHelpOracle(t *testing.T) {
	binary := os.Getenv("NATIVE_GROK_ORACLE")
	if binary == "" {
		t.Skip("native help oracle not configured")
	}
	versionHome := t.TempDir()
	probe := exec.Command(binary, "--version")
	probe.Env = []string{"HOME=" + versionHome, "GROK_HOME=" + versionHome, "GROK_DISABLE_AUTOUPDATER=1", "PATH=" + os.Getenv("PATH")}
	raw, err := probe.Output()
	fields := strings.Fields(string(raw))
	if err != nil || len(fields) < 2 || fields[0] != "grok" {
		t.Fatalf("native version: %v %q", err, raw)
	}
	for _, command := range grokCorpusFor(t, fields[1]).Commands {
		home := t.TempDir()
		run := exec.Command(binary, append(append([]string{}, command.Path...), "--help")...)
		run.Env = []string{"HOME=" + home, "GROK_HOME=" + home, "GROK_DISABLE_AUTOUPDATER=1", "PATH=" + os.Getenv("PATH")}
		out, err := run.Output()
		if err != nil {
			t.Fatalf("%q help: %v", command.Path, err)
		}
		assertGrokHelpValues(t, command.Path, string(out))
	}
}

func TestCodexDaemonUtilityHelpOracle(t *testing.T) {
	binary := os.Getenv("NATIVE_CODEX_ORACLE")
	if binary == "" {
		t.Skip("native help oracle not configured")
	}
	for _, args := range [][]string{{"help", "queue"}, {"queue", "--resume", "--help"}, {"archive", "--help"}, {"help", "unarchive"}, {"delete", "--help"}} {
		home := t.TempDir()
		run := exec.Command(binary, args...)
		run.Env = []string{"HOME=" + home, "CODEX_HOME=" + home, "PATH=" + os.Getenv("PATH")}
		out, err := run.Output()
		if err != nil || !strings.Contains(string(out), "Usage: codex") {
			t.Fatalf("%q help: %v %s", args, err, out)
		}
	}
}
