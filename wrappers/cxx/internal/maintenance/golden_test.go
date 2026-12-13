package maintenance

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// assertGolden compares got with testdata/name. A missing file is written
// once from the code under test; an existing one is never rewritten.
func assertGolden(t *testing.T, name, got string) {
	t.Helper()
	path := filepath.Join("testdata", name)
	want, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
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

// The background child's environment for every engine: which variables are
// dropped, trimmed and made absolute.
func TestChildEnvironmentGolden(t *testing.T) {
	cwd, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	inherited := []string{
		"CDX_CONFIG_PATH=  rel/cdx.json  ", "CLX_CONFIG_PATH=  rel/clx.json  ",
		"CGX_CONFIG_PATH=  rel/cgx.json  ", "CKX_CONFIG_PATH=  rel/ckx.json  ",
		"CODEX_HOME=  rel/codex  ", "CLAUDE_CONFIG_DIR=  rel/claude  ", "GROK_HOME=  rel/grok  ", "KIMI_CODE_HOME=  rel/kimi  ",
		"CDX_CODEX_BIN=  rel/bin/codex  ", "CLX_CLAUDE_BIN=  rel/bin/claude  ", "CGX_GROK_BIN=  rel/bin/grok  ", "CKX_KIMI_BIN=  rel/bin/kimi  ",
		"HOME=  rel/home  ", "XDG_CONFIG_HOME=  rel/xdg  ", "XDG_DATA_HOME=  rel/data  ", "PATH=/usr/bin",
		"CODEX_WRAPPER_RESTARTED=1", "CLAUDE_WRAPPER_RESTARTED=1",
		"CODEX_WRAPPER_RESTART_DEPTH=2", "CLAUDE_WRAPPER_RESTART_DEPTH=2",
		"CXX_CRON_ENGINE_ONLY=1", "CXX_CRON_COORDINATED=1",
		"CDX_AUTH_SESSION_HANDOFF=x", "CLX_AUTH_SESSION_HANDOFF=x",
		"CODEX_ORCH_PEER_SPAWN=1", "CXX_LAUNCH_UPDATED=42", "NOVALUE", "EMPTY=",
	}
	var b strings.Builder
	for _, engine := range []string{"codex", "claude", "grok", "kimi", "unknown"} {
		env, err := childEnv(engine, "  configs/"+engine+".json", inherited)
		b.WriteString("== " + engine + "\n")
		if err != nil {
			b.WriteString("error: " + err.Error() + "\n")
			continue
		}
		for _, item := range env {
			b.WriteString(strings.ReplaceAll(item, cwd, "$CWD") + "\n")
		}
	}
	_, err = childEnv("codex", "   ", inherited)
	b.WriteString("== empty source\nerror: " + err.Error() + "\n")
	assertGolden(t, "child_env.golden", b.String())
}
