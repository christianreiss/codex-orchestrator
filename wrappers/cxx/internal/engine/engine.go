// Package engine holds the facts that differ between the four engines the
// wrapper drives: names, config file and variable, native home and binary
// variables, and the marker of a wrapper continuation.
//
// It is a leaf (standard library only), so every package can use it,
// including update, maintenance and communicator. Per-engine operations
// (version probe, native install, credential protection, sync) need the
// native and app packages, which import those packages, so they stay with
// their callers.
package engine

// Descriptor is one engine.
type Descriptor struct {
	// Name is the engine name in configs and API requests.
	Name string
	// Wrapper is the alias that selects the engine (cdx, clx, cgx, ckx).
	Wrapper string
	// ConfigFile is the signed config's file name under
	// $XDG_CONFIG_HOME/codex-orchestrator.
	ConfigFile string
	// ConfigEnv overrides the signed config's path.
	ConfigEnv string
	// HomeEnv is the native CLI's home variable.
	HomeEnv string
	// WrapperHome is true when the wrapper itself honours HomeEnv. Claude's
	// is removed from the CLI's environment instead (internal/claude/env.go).
	WrapperHome bool
	// BinEnv overrides the native CLI executable.
	BinEnv string
	// RestartedEnv marks the continuation after a wrapper self-update.
	RestartedEnv string
}

// all is in the fixed order every engine walk uses.
var all = []Descriptor{
	{Name: "codex", Wrapper: "cdx", ConfigFile: "cdx.json", ConfigEnv: "CDX_CONFIG_PATH",
		HomeEnv: "CODEX_HOME", WrapperHome: true, BinEnv: "CDX_CODEX_BIN", RestartedEnv: "CODEX_WRAPPER_RESTARTED"},
	{Name: "claude", Wrapper: "clx", ConfigFile: "clx.json", ConfigEnv: "CLX_CONFIG_PATH",
		HomeEnv: "CLAUDE_CONFIG_DIR", WrapperHome: false, BinEnv: "CLX_CLAUDE_BIN", RestartedEnv: "CLAUDE_WRAPPER_RESTARTED"},
	{Name: "grok", Wrapper: "cgx", ConfigFile: "cgx.json", ConfigEnv: "CGX_CONFIG_PATH",
		HomeEnv: "GROK_HOME", WrapperHome: true, BinEnv: "CGX_GROK_BIN", RestartedEnv: "CGX_WRAPPER_RESTARTED"},
	{Name: "kimi", Wrapper: "ckx", ConfigFile: "ckx.json", ConfigEnv: "CKX_CONFIG_PATH",
		HomeEnv: "KIMI_CODE_HOME", WrapperHome: true, BinEnv: "CKX_KIMI_BIN", RestartedEnv: "CKX_WRAPPER_RESTARTED"},
}

// All returns every engine in the fixed order codex, claude, grok, kimi.
func All() []Descriptor {
	return append([]Descriptor(nil), all...)
}

// Names returns the engine names in the order of All.
func Names() []string {
	names := make([]string, len(all))
	for i, d := range all {
		names[i] = d.Name
	}
	return names
}

// Lookup returns the engine with this exact name.
func Lookup(name string) (Descriptor, bool) {
	for _, d := range all {
		if d.Name == name {
			return d, true
		}
	}
	return Descriptor{}, false
}

// ForWrapper returns the engine an alias (cdx, clx, cgx, ckx) selects.
func ForWrapper(alias string) (Descriptor, bool) {
	for _, d := range all {
		if d.Wrapper == alias {
			return d, true
		}
	}
	return Descriptor{}, false
}
