package agentbus

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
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

// The config and credential variables a detached worker service is pinned
// to, for default and overridden config paths.
func TestEngineFactsGolden(t *testing.T) {
	home := t.TempDir()
	var b strings.Builder
	for _, source := range []string{"default", "override"} {
		t.Run(source, func(t *testing.T) {
			t.Setenv("HOME", home)
			for _, key := range []string{"XDG_CONFIG_HOME", "CODEX_HOME", "GROK_HOME", "KIMI_CODE_HOME", "CXX_GROK_BASE_HOME", "CXX_KIMI_BASE_HOME", "CLAUDE_CONFIG_DIR"} {
				t.Setenv(key, "")
			}
			for _, key := range []string{"CDX_CONFIG_PATH", "CLX_CONFIG_PATH", "CGX_CONFIG_PATH", "CKX_CONFIG_PATH"} {
				value := ""
				if source == "override" {
					value = filepath.Join(home, "override", key)
				}
				t.Setenv(key, value)
			}
			environment, err := serviceConfigEnvironment()
			if err != nil {
				t.Fatal(err)
			}
			keys := make([]string, 0, len(environment))
			for key := range environment {
				keys = append(keys, key)
			}
			sort.Strings(keys)
			b.WriteString("== " + source + "\n")
			for _, key := range keys {
				fmt.Fprintf(&b, "%s=%s\n", key, strings.ReplaceAll(environment[key], home, "$HOME"))
			}
		})
	}
	assertEngineFactsGolden(t, "engine_facts.golden", b.String())
}
