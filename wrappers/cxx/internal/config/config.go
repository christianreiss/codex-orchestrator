// Package config defines the typed per-host wrapper config baked by the
// orchestrator's api/src/services/wrapper-config.ts. The struct mirrors
// schemas/host-config-v1.json.
package config

import (
	"strings"

	engines "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/engine"
)

const SchemaVersion = 1

const (
	EngineCodex  = "codex"
	EngineClaude = "claude"
	EngineGrok   = "grok"
	EngineKimi   = "kimi"
)

type SessionHousekeepingPolicy struct {
	Enabled       bool  `json:"enabled"`
	RetentionDays int   `json:"retention_days"`
	MaxBytes      int64 `json:"max_bytes"`
	MinAgeDays    int   `json:"min_age_days"`
}

type RTKArtifact struct {
	URL    string `json:"url"`
	SHA256 string `json:"sha256"`
}
type RTKPolicy struct {
	AdapterMode    string                 `json:"adapter_mode"`
	Enabled        bool                   `json:"enabled"`
	Protocol       int                    `json:"protocol"`
	Version        string                 `json:"version"`
	PolicyRevision *string                `json:"policy_revision"`
	Artifacts      map[string]RTKArtifact `json:"artifacts"`
}

type SpeechInputPolicy struct {
	Enabled    bool    `json:"enabled"`
	Override   *bool   `json:"override"`
	Global     bool    `json:"global"`
	Supported  bool    `json:"supported"`
	Activation *string `json:"activation"`
	Control    string  `json:"control"`
}

type Config struct {
	SpeechInput         *SpeechInputPolicy         `json:"speech_input,omitempty"`
	RTK                 *RTKPolicy                 `json:"rtk,omitempty"`
	SessionHousekeeping *SessionHousekeepingPolicy `json:"session_housekeeping,omitempty"`
	SchemaVersion       int                        `json:"schema_version"`
	Engine              string                     `json:"engine"`
	IssuedAt            string                     `json:"issued_at"`
	ExpiresAt           *string                    `json:"expires_at,omitempty"`
	Orchestrator        Orchestrator               `json:"orchestrator"`
	Host                Host                       `json:"host"`
	EngineOptions       EngineOptions              `json:"engine_options"`
	AgentMessaging      AgentMessaging             `json:"agent_messaging,omitempty"`
	Wrapper             Wrapper                    `json:"wrapper"`
	ConfigVersion       int64                      `json:"config_version,omitempty"`

	// sourcePath is local loader metadata, never part of the signed JSON. It lets
	// long-running wrapper capabilities re-check the same signed policy file
	// after an administrator changes fleet state.
	sourcePath string

	// signed records that the document's detached signature was verified here.
	signed bool
}

// Signed reports whether c came from bytes whose signature this binary
// verified. Only such a config may name a wrapper release to install.
func (c *Config) Signed() bool { return c != nil && c.signed }

// SourcePath returns the signed config file used to load c. The value is
// process-local metadata and is never marshalled into the host config.
func (c *Config) SourcePath() string {
	if c == nil {
		return ""
	}
	return c.sourcePath
}

// WithSourcePath returns a copy of c that is stored at path.
func (c *Config) WithSourcePath(path string) *Config {
	stored := *c
	stored.sourcePath = path
	return &stored
}

type Orchestrator struct {
	// CommunicatorStateProtocol is part of the signed schema but decides
	// nothing: an enabled communicator always uses control state.
	CommunicatorStateProtocol  int     `json:"communicator_state_protocol,omitempty"`
	CommunicatorProtocol       int     `json:"communicator_protocol,omitempty"`
	CommunicatorSyncProtocol   int     `json:"communicator_sync_protocol,omitempty"`
	CommunicatorCacheProtocol  int     `json:"communicator_cache_protocol,omitempty"`
	CommunicatorUpdateProtocol int     `json:"communicator_update_protocol,omitempty"`
	BaseURL                    string  `json:"base_url"`
	APIKey                     string  `json:"api_key"`
	CABundlePath               *string `json:"ca_bundle_path,omitempty"`
	AllowInsecure              bool    `json:"allow_insecure"`
	InstallationID             string  `json:"installation_id"`
}

type Host struct {
	ID                  int64  `json:"id"`
	FQDN                string `json:"fqdn"`
	Secure              bool   `json:"secure"`
	BrowserOSMCPEnabled bool   `json:"browseros_mcp_enabled,omitempty"`
	// LaunchPicker is the console's launch-picker setting for this host (host
	// override, else fleet default): an interactive persona launch opens the
	// model picker first. Absent means off.
	LaunchPicker bool `json:"launch_picker,omitempty"`
	// AgentMessagingEnabled is the retired per-host Agent Messaging switch. It
	// is still decoded so configs signed before the fleet switch became the
	// only switch keep loading, but nothing reads it.
	AgentMessagingEnabled bool     `json:"agent_messaging_enabled,omitempty"`
	Engines               string   `json:"engines,omitempty"`
	EnginesList           []string `json:"engines_list,omitempty"`
	// FleetDisabledEngines names the engines an administrator has switched off
	// fleet-wide. It is suspension, not removal: the engine stays in the host
	// assignment (Engines/EnginesList, which EngineDrift compares), its alias
	// and signed config stay on disk, and launches/maintenance pause until the
	// switch is turned back on. Omitted when nothing is suspended.
	FleetDisabledEngines []string `json:"fleet_disabled_engines,omitempty"`
	// DestroyEngines are open fleet-wide "destroy engine" requests this host
	// must carry out. Unlike suspension this deletes the engine from the host
	// (internal/enginedestroy). Omitted when there are none.
	DestroyEngines []DestroyDirective `json:"destroy_engines,omitempty"`
}

// DestroyDirective names one engine to remove and the request that asked.
type DestroyDirective struct {
	Engine    string `json:"engine"`
	RequestID string `json:"request_id"`
}

// Engine-disabled refusal scopes carried by the orchestrator's 403
// `engine_disabled` body. A body without a scope comes from a server older
// than the fleet switch and always meant host-level removal.
const (
	EngineDisabledScopeFleet = "fleet"
	EngineDisabledScopeHost  = "host"
)

// EngineSuspended reports whether the signed config says engine is switched
// off fleet-wide. A nil config is never suspended.
func (c *Config) EngineSuspended(engine string) bool {
	if c == nil {
		return false
	}
	return containsEngine(c.Host.FleetDisabledEngines, engine)
}

// SuspensionDrift reports whether two fleet-suspension lists name different
// engine sets. Unknown names and blanks are ignored on both sides.
func SuspensionDrift(local, remote []string) bool {
	l, r := normalizeEngines(local), normalizeEngines(remote)
	if len(l) != len(r) {
		return true
	}
	for engine := range r {
		if !l[engine] {
			return true
		}
	}
	return false
}

// EngineLabel is the human product name used in operator-facing refusals.
func EngineLabel(engine string) string {
	if d, ok := engines.Lookup(strings.ToLower(strings.TrimSpace(engine))); ok {
		return d.Label
	}
	return "Engine"
}

// FleetDisabledMessage is the launch refusal for an engine switched off for
// the whole fleet. Every persona prints exactly this text.
func FleetDisabledMessage(engine string) string {
	return EngineLabel(engine) + " is disabled fleet-wide by the administrator."
}

// HostDisabledMessage is the launch refusal for an engine removed from this
// host's assignment.
func HostDisabledMessage(engine string) string {
	return EngineLabel(engine) + " is disabled for this host by the administrator."
}

// EngineDisabledMessage picks the refusal text for an engine_disabled scope.
func EngineDisabledMessage(engine, scope string) string {
	if strings.EqualFold(strings.TrimSpace(scope), EngineDisabledScopeFleet) {
		return FleetDisabledMessage(engine)
	}
	return HostDisabledMessage(engine)
}

func containsEngine(list []string, engine string) bool {
	engine = strings.ToLower(strings.TrimSpace(engine))
	if engine == "" {
		return false
	}
	for _, value := range list {
		if strings.ToLower(strings.TrimSpace(value)) == engine {
			return true
		}
	}
	return false
}

func normalizeEngines(in []string) map[string]bool {
	out := map[string]bool{}
	for _, engine := range in {
		engine = strings.ToLower(strings.TrimSpace(engine))
		if engine == EngineCodex || engine == EngineClaude || engine == EngineGrok || engine == EngineKimi {
			out[engine] = true
		}
	}
	return out
}

type ModelPolicy struct {
	Engine         string            `json:"engine"`
	LatestModels   []string          `json:"latest_models"`
	LatestOnly     bool              `json:"latest_only"`
	Replacements   map[string]string `json:"replacements"`
	DisabledModels []string          `json:"disabled_models,omitempty"`
}

type EngineOptions struct {
	NativeFullAccess        bool         `json:"native_full_access,omitempty"`
	ModelPolicy             *ModelPolicy `json:"model_policy,omitempty"`
	Silent                  bool         `json:"silent"`
	ModelOverride           *string      `json:"model_override,omitempty"`
	ReasoningEffortOverride *string      `json:"reasoning_effort_override,omitempty"`
	AdminThemeHint          *string      `json:"admin_theme_hint,omitempty"`
	ClaudeModelOverride     *string      `json:"claude_model_override,omitempty"`
	// ClaudeAutoCompact is the fleet's auto-compact choice as Claude Code
	// settings keys (top-level autoCompactWindow and/or
	// modelSettings.<model>.autoCompactWindow). The wrapper puts it into the
	// --settings overlay; absent means the fleet leaves it to the user.
	ClaudeAutoCompact map[string]any `json:"claude_auto_compact,omitempty"`
	// ClaudeSkipAccountDialog asks the wrapper to turn off Claude Code's
	// "This session belongs to another account" guard (2.1.339+) through the
	// --settings overlay, so pool account moves neither prompt nor stop a
	// `-p --resume`. Absent means the fleet leaves the guard on.
	ClaudeSkipAccountDialog              bool    `json:"claude_skip_account_dialog,omitempty"`
	KimiModelOverride                    *string `json:"kimi_model_override,omitempty"`
	KimiReasoningEffortOverride          *string `json:"kimi_reasoning_effort_override,omitempty"`
	GrokModelOverride                    *string `json:"grok_model_override,omitempty"`
	GrokReasoningEffortOverride          *string `json:"grok_reasoning_effort_override,omitempty"`
	DangerouslyBypassApprovalsAndSandbox bool    `json:"dangerously_bypass_approvals_and_sandbox,omitempty"`
	// ModelCatalog is the model/effort menu offered by the bare-cxx launchpad.
	// Configs signed before it existed decode it as nil.
	ModelCatalog *ModelCatalog `json:"model_catalog,omitempty"`
}

// ModelCatalog lists the models an engine may launch with and the efforts
// each accepts. SessionEfforts are valid for one launch but never persisted.
//
// MinCLIVersions and LiveCatalogModels are additive: configs from older servers
// omit them. MinCLIVersions carries every known native floor, including models
// the server left out of Models for an old observed CLI. LiveCatalogModels are
// unverified models a launcher offers only when the host's native catalog
// lists them; older wrappers never read the key and so never offer them.
type ModelCatalog struct {
	DefaultModel      string              `json:"default_model"`
	Models            []ModelCatalogEntry `json:"models"`
	MinCLIVersions    map[string]string   `json:"min_cli_versions,omitempty"`
	LiveCatalogModels []ModelCatalogEntry `json:"live_catalog_models,omitempty"`
}

type ModelCatalogEntry struct {
	MinCLIVersion  string   `json:"min_cli_version,omitempty"`
	Model          string   `json:"model"`
	Efforts        []string `json:"efforts"`
	SessionEfforts []string `json:"session_efforts"`
	DefaultEffort  *string  `json:"default_effort"`
	// Tier is the model's fleet tier (1-5) the launchpad's single-engine
	// model cross places by. Additive: configs from older servers omit it,
	// which decodes as 0 (unranked) and keeps the single model card.
	Tier int `json:"tier,omitempty"`
}

// AgentMessaging is optional for backward compatibility. A missing block
// decodes to Enabled=false, keeping old signed configs dormant.
type AgentMessaging struct {
	ReceiverEnabled bool `json:"receiver_enabled,omitempty"`
	// CapacityContinueEnabled lets the Codex receiver queue a "continue" after a
	// turn fails with a transient model-capacity error. Codex only.
	CapacityContinueEnabled bool `json:"capacity_continue_enabled,omitempty"`
	Enabled                 bool `json:"enabled"`
	RelayPollSeconds        int  `json:"relay_poll_seconds,omitempty"`
	QueuedTTLSeconds        int  `json:"queued_ttl_seconds,omitempty"`
	ChannelPreviewEnabled   bool `json:"channel_preview_enabled,omitempty"`
	// ListenEnabled gates the model-initiated receive plane: `agent_listen` and
	// the receive-capable bind it needs. Engine-neutral on purpose, unlike
	// ChannelPreviewEnabled, which stays Claude-only because it governs
	// unsolicited push into a transcript rather than a tool call the model made.
	ListenEnabled bool `json:"listen_enabled,omitempty"`
}

type Wrapper struct {
	Version      string `json:"version"`
	Track        string `json:"track"`
	AutoUpdate   bool   `json:"auto_update"`
	BinaryURL    string `json:"binary_url"`
	BinarySHA256 string `json:"binary_sha256"`
}

// EngineDrift reports whether the server's engine set differs from the
// locally baked one. An empty remote set (offline, old server) is never drift.
func EngineDrift(local, remote []string) bool {
	l, r := normalizeEngines(local), normalizeEngines(remote)
	if len(r) == 0 {
		return false
	}
	if len(l) != len(r) {
		return true
	}
	for engine := range r {
		if !l[engine] {
			return true
		}
	}
	return false
}

// EnabledEngines returns the signed host engine set with the selected persona
// included as a fail-safe. It accepts both modern engines_list and the legacy
// comma-separated engines field.
func EnabledEngines(host Host, selected string) []string {
	raw := append([]string(nil), host.EnginesList...)
	if len(raw) == 0 {
		raw = strings.Split(host.Engines, ",")
	}
	raw = append(raw, selected)
	seen := map[string]bool{}
	out := make([]string, 0, 2)
	for _, engine := range raw {
		engine = strings.ToLower(strings.TrimSpace(engine))
		if (engine == EngineCodex || engine == EngineClaude || engine == EngineGrok || engine == EngineKimi) && !seen[engine] {
			seen[engine] = true
			out = append(out, engine)
		}
	}
	return out
}
