package claude

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
)

func TestApplyRuntimeAccountDialogAddsEnvAndKeepsOverlay(t *testing.T) {
	overlay := filepath.Join(t.TempDir(), "settings-x.json")
	if err := os.WriteFile(overlay, []byte(`{"apiKeyHelper":"","env":{"DISABLE_AUTOUPDATER":"1"}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := applyRuntimeAccountDialog(overlay, true); err != nil {
		t.Fatal(err)
	}
	raw, _ := os.ReadFile(overlay)
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	env := doc["env"].(map[string]any)
	if env["CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG"] != "1" || env["DISABLE_AUTOUPDATER"] != "1" {
		t.Fatalf("env = %v", env)
	}
	if doc["apiKeyHelper"] != "" {
		t.Fatalf("overlay keys must stay: %v", doc)
	}
	info, err := os.Stat(overlay)
	if err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("overlay mode = %v, %v", info.Mode().Perm(), err)
	}
}

func TestApplyRuntimeAccountDialogOffLeavesOverlay(t *testing.T) {
	overlay := filepath.Join(t.TempDir(), "settings-x.json")
	const original = `{"env":{"DISABLE_AUTOUPDATER":"1"}}`
	if err := os.WriteFile(overlay, []byte(original), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := applyRuntimeAccountDialog(overlay, false); err != nil {
		t.Fatal(err)
	}
	if raw, _ := os.ReadFile(overlay); string(raw) != original {
		t.Fatalf("overlay changed while off: %s", raw)
	}
	if err := applyRuntimeAccountDialog("", false); err != nil {
		t.Fatalf("off needs no overlay: %v", err)
	}
	if err := applyRuntimeAccountDialog("", true); err == nil {
		t.Fatal("a missing overlay must be reported")
	}
}

func TestEngineOptionsDecodesSkipAccountDialog(t *testing.T) {
	var opts config.EngineOptions
	if err := json.Unmarshal([]byte(`{"silent":false,"claude_skip_account_dialog":true}`), &opts); err != nil {
		t.Fatal(err)
	}
	if !opts.ClaudeSkipAccountDialog {
		t.Fatal("claude_skip_account_dialog not decoded")
	}
}
