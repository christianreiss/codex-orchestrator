package claude

import (
	"encoding/json"
	"strings"
)

// userModelAliases is what the newest managed Claude Code resolves each family
// alias to. The signed launch catalog carries neither the aliases nor which
// models still read the top-level key, so both lists move with the registry.
var userModelAliases = map[string]string{
	"opus":   "claude-opus-5-6",
	"sonnet": "claude-sonnet-5-6",
	"haiku":  "claude-haiku-5-5",
	"fable":  "claude-fable-5-2",
}

// UserSettingsPreferences reads native user-scope model preferences. A selected
// launch model chooses its own saved effort without changing the saved model.
// Canonical fleet IDs are used as modelSettings keys; the native [1m] modifier
// does not change the underlying model's preference.
func UserSettingsPreferences(raw []byte, selectedModel string) (model, effort string) {
	var settings struct {
		Model         string `json:"model"`
		EffortLevel   string `json:"effortLevel"`
		ModelSettings map[string]struct {
			EffortLevel string `json:"effortLevel"`
		} `json:"modelSettings"`
	}
	if json.Unmarshal(raw, &settings) != nil {
		return "", ""
	}
	model = strings.TrimSpace(settings.Model)
	selectedModel = strings.TrimSpace(selectedModel)
	if selectedModel == "" {
		selectedModel = model
	}
	selectedModel = strings.TrimSuffix(selectedModel, "[1m]")
	canonical := selectedModel
	if resolved, exists := userModelAliases[selectedModel]; exists {
		canonical = resolved
	}
	// Native reads the resolved model's entry before one keyed by the alias.
	for _, key := range []string{canonical, selectedModel} {
		if value := strings.TrimSpace(settings.ModelSettings[key].EffortLevel); value != "" {
			return model, value
		}
	}
	// The old user-level effort key stopped applying with Opus 5.5.
	switch canonical {
	case "claude-mythos-5-2", "claude-fable-5-2", "claude-opus-5-6", "claude-opus-5-5", "claude-sonnet-5-6", "claude-sonnet-5-5", "claude-haiku-5-5":
		return model, ""
	}
	return model, strings.TrimSpace(settings.EffortLevel)
}
