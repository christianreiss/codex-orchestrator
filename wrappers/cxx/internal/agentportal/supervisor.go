package agentportal

import (
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"strings"
)

// LaunchModel is the model a launch of engine selects, as the user gave it
// (an alias such as "mythos" included): --model/-m, else the fleet override,
// else the catalog default; empty when none is known. The provider lease
// names it too (cxx 1.1.10).
func LaunchModel(cfg *config.Config, engine string, nativeArgs []string) string {
	return supervisorModel(cfg, StartInput{Engine: engine, NativeArgs: nativeArgs})
}

// Pin the launch selection for recovery rather than reading a later fleet default.
func supervisorModel(cfg *config.Config, input StartInput) string {
	for i, arg := range input.NativeArgs {
		if (arg == "--model" || arg == "-m") && i+1 < len(input.NativeArgs) {
			return input.NativeArgs[i+1]
		}
		if input.Engine == "kimi" && strings.HasPrefix(arg, "-m=") {
			return strings.TrimPrefix(arg, "-m=")
		}
		if strings.HasPrefix(arg, "--model=") {
			return strings.TrimPrefix(arg, "--model=")
		}
	}
	if cfg == nil {
		return ""
	}
	var override *string
	switch input.Engine {
	case "codex":
		override = cfg.EngineOptions.ModelOverride
	case "claude":
		override = cfg.EngineOptions.ClaudeModelOverride
	case "grok":
		override = cfg.EngineOptions.GrokModelOverride
	case "kimi":
		override = kimiModelOverride(cfg)
	default:
		return ""
	}
	if override != nil && strings.TrimSpace(*override) != "" {
		return strings.TrimSpace(*override)
	}
	if cfg.EngineOptions.ModelCatalog != nil {
		return cfg.EngineOptions.ModelCatalog.DefaultModel
	}
	return ""
}
