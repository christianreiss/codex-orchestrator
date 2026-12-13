package homeowner

import (
	"errors"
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

// The repair roots under a home, including the engines' home variables in
// their order.
func TestEngineFactsGolden(t *testing.T) {
	home := t.TempDir()
	for _, key := range []string{"KIMI_CODE_HOME", "GROK_HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME"} {
		dir := filepath.Join(home, "env", key)
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
		t.Setenv(key, "  "+dir+"  ")
	}
	for _, name := range []string{".config/codex-orchestrator", ".cxx", ".claude", ".codex", ".grok", ".kimi-code"} {
		if err := os.MkdirAll(filepath.Join(home, name), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	var b strings.Builder
	for _, root := range RepairRoots(home, filepath.Join(home, ".config", "codex-orchestrator", "cdx.json")) {
		b.WriteString(strings.ReplaceAll(root, home, "$HOME") + "\n")
	}
	assertEngineFactsGolden(t, "engine_facts.golden", b.String())
}
