package sessionguard

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// assertEngineFactsGolden compares got with testdata/name. A missing file is
// written once from the code under test; an existing one is never rewritten.
func assertEngineFactsGolden(t *testing.T, name, got string) {
	t.Helper()
	path := filepath.Join("testdata", name)
	want, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		if err := os.MkdirAll("testdata", 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(got), 0o644); err != nil {
			t.Fatal(err)
		}
		t.Fatalf("created %s; run again", path)
	}
	if err != nil {
		t.Fatal(err)
	}
	if string(want) != got {
		t.Fatalf("%s changed:\n--- want\n%s\n--- got\n%s", path, want, got)
	}
}

// The native session root of every engine name, with and without the
// engines' home variables.
func TestEngineFactsGolden(t *testing.T) {
	home := t.TempDir()
	var b strings.Builder
	for _, source := range []string{"default", "env"} {
		t.Run(source, func(t *testing.T) {
			t.Setenv("HOME", home)
			for _, key := range []string{"CODEX_HOME", "CLAUDE_CONFIG_DIR", "GROK_HOME", "KIMI_CODE_HOME"} {
				value := ""
				if source == "env" {
					value = filepath.Join(home, "env", key)
				}
				t.Setenv(key, value)
			}
			b.WriteString("== " + source + "\n")
			for _, name := range []string{"codex", "claude", "grok", "kimi", "", "Codex", "other"} {
				root, err := Root(name)
				fmt.Fprintf(&b, "%q: %s %v\n", name, strings.ReplaceAll(root, home, "$HOME"), err)
			}
		})
	}
	assertEngineFactsGolden(t, "engine_facts.golden", b.String())
}
