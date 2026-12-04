package codexapp

import (
	"bytes"
	"strings"
	"testing"
)

// Codex 0.174 `--cloud` is refused before any configuration, lease or auth
// work, through both cdx and the native codex shim; help stays native.
func TestCodexCloudChatsFailBeforeConfig(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	for _, args := range [][]string{{"--cloud"}, {"--cloud", "prompt"}, {"resume", "--cloud", "--last"}, {"fork", "--cloud", "--last"}, {"--env", "env_1", "--cloud"}} {
		for name, run := range map[string]func([]string, *bytes.Buffer, *bytes.Buffer) int{
			"cdx":    func(a []string, o, e *bytes.Buffer) int { return Run(a, o, e) },
			"native": func(a []string, o, e *bytes.Buffer) int { return RunNative(a, o, e) },
		} {
			var out, stderr bytes.Buffer
			if code := run(args, &out, &stderr); code != 2 || !strings.Contains(stderr.String(), "--cloud (Codex Cloud chats) is not supported under cdx") {
				t.Fatalf("%s %q: %d %s", name, args, code, stderr.String())
			}
		}
	}
	for _, args := range [][]string{{"--cloud", "--help"}, {"resume", "--cloud", "--help"}} {
		if !isHelpPassthrough(args) {
			t.Fatalf("%q: native help lost", args)
		}
	}
}
