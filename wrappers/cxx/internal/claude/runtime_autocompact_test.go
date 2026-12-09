package claude

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestApplyRuntimeAutoCompactMergesOnlyCompactionKeys(t *testing.T) {
	overlay := filepath.Join(t.TempDir(), "settings-x.json")
	if err := os.WriteFile(overlay, []byte(`{"apiKeyHelper":"","env":{"DISABLE_AUTOUPDATER":"1"}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	fragment := map[string]any{
		"autoCompactWindow": "auto",
		"modelSettings": map[string]any{
			"claude-opus-5-5":   map[string]any{"autoCompactWindow": float64(400000), "effortLevel": "max"},
			"claude-sonnet-5-5": map[string]any{"autoCompactWindow": float64(50)},
		},
		"env": map[string]any{"ANTHROPIC_API_KEY": "nope"},
	}
	if err := applyRuntimeAutoCompact(overlay, fragment); err != nil {
		t.Fatal(err)
	}
	raw, _ := os.ReadFile(overlay)
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	if doc["autoCompactWindow"] != "auto" {
		t.Fatalf("autoCompactWindow = %v", doc["autoCompactWindow"])
	}
	models := doc["modelSettings"].(map[string]any)
	opus := models["claude-opus-5-5"].(map[string]any)
	if opus["autoCompactWindow"] != float64(400000) || opus["effortLevel"] != nil {
		t.Fatalf("opus entry = %v", opus)
	}
	if _, ok := models["claude-sonnet-5-5"]; ok {
		t.Fatal("an out-of-range window must be dropped")
	}
	env := doc["env"].(map[string]any)
	if _, ok := env["ANTHROPIC_API_KEY"]; ok || env["DISABLE_AUTOUPDATER"] != "1" {
		t.Fatalf("env must stay the overlay's own: %v", env)
	}
}

func TestApplyRuntimeAutoCompactWithoutFragmentLeavesOverlay(t *testing.T) {
	overlay := filepath.Join(t.TempDir(), "settings-y.json")
	const body = `{"apiKeyHelper":""}`
	if err := os.WriteFile(overlay, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := applyRuntimeAutoCompact(overlay, nil); err != nil {
		t.Fatal(err)
	}
	if err := applyRuntimeAutoCompact(overlay, map[string]any{"autoCompactWindow": "manual"}); err != nil {
		t.Fatal(err)
	}
	raw, _ := os.ReadFile(overlay)
	if string(raw) != body {
		t.Fatalf("overlay changed: %s", raw)
	}
	if err := applyRuntimeAutoCompact("", map[string]any{"autoCompactWindow": "auto"}); err == nil {
		t.Fatal("a missing overlay must be reported")
	}
}
