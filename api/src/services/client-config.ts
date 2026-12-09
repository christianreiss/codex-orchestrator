import { kimiNativeOwnedPaths, migrateStoredKimiNativeSettings, normalizeKimiNativeSettings, renderKimiNativeToml } from './kimi-native-settings.js';
import type { ModelPolicy } from './model-policy.js';
import { assertCodexSettingsModelSupport, codexModelUpgradesForHost } from './codex-model-support.js';
import { assertClaudeSettingsModelSupport } from './claude-model-support.js';
import { mutateOwnerState, ownerRuntimeFor } from '../control-plane/state/runtime.js';
import { persistAuditLog } from './audit-log.js';
import type { logs } from '../db/schema.js';
import type { Json } from '../control-plane/commands.js';
/**
 * Client config (codex/claude wrapper config.toml) admin service.
 *
 * - adminFetch() returns the latest stored config document.
 * - render(settings) normalizes + renders settings → TOML body, returning
 *   the sha and size_bytes.
 * - store(payload, sourceHostId) renders + upserts a new row into
 *   `client_config_documents`. The legacy PHP stores the latest doc and
 *   serves it back to hosts via /config/retrieve (a separate route).
 *
 * TOML structure intentionally mirrors src/Services/TomlRenderer.php:
 *
 *   <root scalars: model, model_provider, …>
 *   notify = […]
 *
 *   [features]
 *   …
 *   [notice]
 *   …
 *   [security]
 *   …
 *   [sandbox_workspace_write]
 *   …
 *   [shell_environment_policy]
 *   inherit = "…"
 *   set = { … }
 *   …
 *
 *   [[profiles]]
 *   name = "…"
 *   …
 *
 *   [[mcp_servers]]
 *   name = "…"
 *   …
 */
import { createHash } from 'node:crypto';
import { claudeSettingsFastModeDeprecated } from './claude-fast-mode.js';
import {
  codexMcpServers,
  mergeNativeSettings,
  nativeRecord,
  validateCodexConfigDocument,
  validateCodexFeatureDocument,
} from './codex-native-settings.js';
import { desc, eq } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import { clientConfigDocuments } from '../db/schema.js';
import { ConflictError, ValidationError } from '../http/errors.js';
import { nowIso } from '../util/timestamp.js';
import { wsPublisher } from '../ws/publisher.js';
import { claudeSupportsLegacyUserEffort } from './claude-effort.js';
import { claudeCanonicalModelId } from './claude-models.js';
import { claudeNativeOwnedPaths, normalizeClaudeNativeSettings } from './claude-native-settings.js';
import { assertNativeConfigSupport } from './native-config-support.js';
import {
  CLAUDE_MODEL_DEFAULT_REASONING_EFFORTS,
  type NormalizedSettings,
  defaultCodexReasoningEffortForModel,
  normalizeReasoningEffort,
  normalizeReasoningEffortForModel,
  normalizeSettings,
  validateCodexFeatureAuthoring,
  validateClaudeAdvisorAuthoring,
  validateClaudeFastModeAuthoring,
  claudeAdvisorProblem,
  claudeAdvisorRankProblem,
  normalizeStoredModel,
  normalizeClaudeModel,
  normalizeClaudeEffortLevel,
  normalizeStoredCodexEffort,
  modelEntry,
  settingsHash,
  DEFAULT_CLAUDE_PERMISSION_MODE,
} from './config-normalizer.js';
import { ENGINE_CLAUDE, ENGINE_CODEX, ENGINE_GROK, ENGINE_KIMI, ENGINE_COMMANDS, type Engine } from '../util/engine.js';
import {
  GROK_DEFAULT_MODEL,
  GROK_DEFAULT_CONTEXT_WINDOW,
  GROK_MODEL_DEFAULT_REASONING_EFFORTS,
  GROK_SUPPORTED_MODELS,
  normalizeGrokContextWindow,
  normalizeGrokEffort,
  normalizeGrokModel,
} from './grok-models.js';
import {
  KIMI_DEFAULT_MODEL,
  KIMI_MODEL_CONTEXT_WINDOWS,
  KIMI_DEFAULT_CONTEXT_WINDOW,
  KIMI_MODEL_DEFAULT_REASONING_EFFORTS,
  KIMI_SUPPORTED_MODELS,
  KIMI_MODEL_CAPABILITIES,
  KIMI_MODEL_REASONING_EFFORTS,
  kimiRetiredContextWindow,
  normalizeKimiContextWindow,
  normalizeKimiEffort,
  normalizeKimiModel,
} from './kimi-models.js';
import { isSafeVersion, versionCompare } from './wrapper-bin-registry.js';
import {
  AGENT_MESSAGING_TOOLS,
  CLAUDE_AGENT_MESSAGING_SERVER,
} from './agent-messaging-tool-names.js';
import { securityLevelEnforcement, type SecurityLevels } from './agent-security-levels.js';
import {
  RESPONSE_VERBOSITY_OUTPUT_STYLE_NAMES,
  type ResponseVerbosityLevel,
} from './agent-response-style.js';
import type { Host } from '../db/schema.js';
import { withClientConfigWriteLock, type ConfigWriteContext } from './client-config-lock.js';
import {
  grokNativeOwnedPaths,
  normalizeGrokNativeSettings,
  renderGrokNativeToml,
} from './grok-native-settings.js';

const SCALAR_KEYS: Array<keyof NormalizedSettings> = [
  'model',
  'model_provider',
  'local_provider',
  'profile',
  'personality',
  'approval_policy',
  'sandbox_mode',
  'web_search',
  'model_reasoning_effort',
  'model_reasoning_summary',
  'model_verbosity',
  'model_supports_reasoning_summaries',
  'model_context_window',
  'model_max_output_tokens',
];

/**
 * Keys codex-cli no longer accepts anywhere (top level or per-profile).
 * Confirmed live against codex-cli 0.156.1, 2026-09-23 (the exact version
 * `cxx`/`cdx` launches): both are reported `is ignored.` in the startup
 * "unrecognized configuration settings" warning. Still accepted into
 * `NormalizedSettings` for ingest back-compat — only the render is skipped.
 */
const DROPPED_SCALAR_RENDER_KEYS = new Set<keyof NormalizedSettings>([
  'model_supports_reasoning_summaries',
  'model_max_output_tokens',
  'personality',
]);

/**
 * `local_provider` was renamed to `oss_provider` upstream. Verified against
 * codex-cli 0.156.1, 2026-09-23: `oss_provider = "…"` produces no warning,
 * `local_provider = "…"` does. The stored/normalized field name stays
 * `local_provider` (existing API/doc contract); only the rendered TOML key
 * changes.
 */
const RENAMED_SCALAR_RENDER_KEYS: Partial<Record<keyof NormalizedSettings, string>> = {
  local_provider: 'oss_provider',
};

const BACKSPACE_CHAR = String.fromCharCode(0x08);

function tomlString(value: string): string {
  // Quote with double quotes, escape backslashes/quotes/control chars.
  // NOTE: use char-class \x08 for backspace; the JS regex `\b` matches
  // a word boundary (not a backspace) and would corrupt every word edge.
  const escaped = value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .split(BACKSPACE_CHAR)
    .join('\\b')
    .replace(/\t/g, '\\t')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(
      // eslint-disable-next-line no-control-regex -- TOML requires escaping literal control characters.
      /[\x00-\x07\x0b\x0c\x0e-\x1f\x7f]/g,
      (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
    );
  return `"${escaped}"`;
}

function tomlValue(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return tomlString(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    return Number.isInteger(value) ? String(value) : String(value);
  }
  if (Array.isArray(value)) {
    const parts = value.map((v) => tomlValue(v)).filter((v): v is string => v !== null);
    return `[${parts.join(', ')}]`;
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>);
    const parts: string[] = [];
    for (const [k, v] of entries) {
      const rendered = tomlValue(v);
      if (rendered !== null) parts.push(`${tomlBareKey(k)} = ${rendered}`);
    }
    return `{ ${parts.join(', ')} }`;
  }
  return null;
}

function tomlBareKey(key: string): string {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : tomlString(key);
}

function isPresentRecord(rec: Record<string, unknown> | null | undefined): boolean {
  if (!rec) return false;
  return Object.values(rec).some(
    (v) =>
      v !== null &&
      v !== undefined &&
      !(typeof v === 'object' && !Array.isArray(v) && Object.keys(v as object).length === 0),
  );
}

function addKeyValue(lines: string[], key: string, value: unknown): void {
  const rendered = tomlValue(value);
  if (rendered === null) return;
  lines.push(`${tomlBareKey(key)} = ${rendered}`);
}

/**
 * First codex-cli that refuses `--profile <name>` while `config.toml` carries
 * `[profiles.*]` and instead layers `$CODEX_HOME/<name>.config.toml` (confirmed
 * live on 0.156.1, 0.157.0 and 0.158.0, 2026-09-29: tables + `--profile` fail
 * with "failed to load configuration"; the sidecar file loads).
 */
/** A name the wrapper may safely turn into `$CODEX_HOME/<name>.config.toml`. */
const PROFILE_FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export const CODEX_PROFILE_FILES_MIN_VERSION = '0.156.1';

/**
 * Whether a host's Codex takes profiles as sidecar files. An unreported version
 * is treated as current: the fleet target is the latest release.
 */
export function codexUsesProfileFiles(clientVersion: string | null | undefined): boolean {
  const version = typeof clientVersion === 'string' ? clientVersion.match(/\d+\.\d+\.\d+/)?.[0] : undefined;
  if (!version) return true;
  return versionCompare(version, CODEX_PROFILE_FILES_MIN_VERSION) >= 0;
}

/**
 * Paths a Codex release removed: from that version on it loads any configured
 * value and ignores it, while older releases still honour it. Fleet documents
 * keep the authored value (operator decision 2026-11-29, first applied to
 * `code_mode_host_grpc`). Sources, per upstream tag:
 * - `features.code_mode_host_grpc`: stable (default on) in 0.163-0.171, removed in 0.172.0.
 * - `features.hosted_search_policy`: under development in 0.168-0.172, deleted
 *   from the 0.173.0 registry (an unknown-key warning only).
 * - `tools.client_search_provider`: 0.168-0.172; 0.173.0's ToolsToml has no such
 *   field and ignores it.
 * - `features.skill_search` (stable, default on) and
 *   `features.command_sessions_world_state`: stage Removed in 0.174.0.
 * - `realtime.voice`: 0.174.0 reads it into an ignored `legacy_voice` field.
 */
export const CODEX_REMOVED_PATH_VERSIONS: Readonly<Record<string, string>> = {
  'features.code_mode_host_grpc': '0.172.0',
  'features.hosted_search_policy': '0.173.0',
  'tools.client_search_provider': '0.173.0',
  'features.skill_search': '0.174.0',
  'features.command_sessions_world_state': '0.174.0',
  'realtime.voice': '0.174.0',
};

/**
 * Omit removed paths from root/native and profile/native settings for a host
 * whose observed Codex has removed them. An unreported version is not proven
 * to be new, so nothing is omitted. Never mutates its input; a table emptied
 * by the omission is dropped. Paths are `<table>.<key>`; map identifiers
 * elsewhere (MCP server names, provider ids) are never interpreted.
 */
export function omitCodexRemovedPaths(settings: unknown, clientVersion: string | null | undefined): unknown {
  const observed = typeof clientVersion === 'string' ? clientVersion.match(/\b\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?\b/)?.[0] : undefined;
  if (!observed || !settings || typeof settings !== 'object' || Array.isArray(settings)) return settings;
  const removed = Object.entries(CODEX_REMOVED_PATH_VERSIONS)
    .filter(([, version]) => versionCompare(observed, version) >= 0)
    .map(([path]) => path.split('.') as [string, string]);
  if (removed.length === 0) return settings;
  const withoutRemoved = (scope: Record<string, unknown>): Record<string, unknown> => {
    let out = scope;
    for (const [table, key] of removed) {
      const current = out[table];
      if (!current || typeof current !== 'object' || Array.isArray(current) || !Object.hasOwn(current, key)) continue;
      const kept = { ...(current as Record<string, unknown>) };
      delete kept[key];
      out = { ...out, [table]: kept };
      if (Object.keys(kept).length === 0) delete out[table];
    }
    return out;
  };
  const layer = (scope: Record<string, unknown>): Record<string, unknown> => {
    const out = withoutRemoved(scope);
    const native = out.native_settings;
    return native && typeof native === 'object' && !Array.isArray(native)
      ? { ...out, native_settings: withoutRemoved(native as Record<string, unknown>) }
      : out;
  };
  const root = layer(settings as Record<string, unknown>);
  return Array.isArray(root.profiles)
    ? { ...root, profiles: root.profiles.map((profile) =>
      profile && typeof profile === 'object' && !Array.isArray(profile) ? layer(profile as Record<string, unknown>) : profile) }
    : root;
}

/**
 * One profile as its own `<name>.config.toml`: a config layer, so its keys sit
 * at the top level rather than under `[profiles.<name>]`.
 */
export function renderProfileToml(profile: Record<string, unknown>): string {
  if (profile.native_settings) return renderNativeToml(codexRenderDocument(profile));
  validateCodexFeatureDocument(asRecord(profile.features), 'settings.profiles');
  const lines: string[] = [];
  for (const key of SCALAR_KEYS) {
    if (key === 'profile' || key === 'local_provider') continue;
    if (DROPPED_SCALAR_RENDER_KEYS.has(key)) continue;
    addKeyValue(lines, key, profile[key]);
  }
  const features = asRecord(profile['features']);
  if (isPresentRecord(features)) {
    if (lines.length > 0) lines.push('');
    lines.push('[features]');
    for (const k of Object.keys(features).sort()) addKeyValue(lines, k, features[k]);
  }
  return lines.length > 0 ? lines.join('\n') + '\n' : '';
}

export function renderToml(normalized: NormalizedSettings, opts: { profileTables?: boolean } = {}): string {
  // No implicit async_compaction: Codex 0.163.0 ships it as UnderDevelopment,
  // default off. Only explicit operator values are rendered.
  if (normalized.native_settings) {
    const document = codexRenderDocument(normalized as unknown as Record<string, unknown>);
    if (opts.profileTables === true && normalized.profiles.length > 0) {
      document.profiles = Object.fromEntries(
        sortEntriesByName(normalized.profiles)
          .filter((profile) => typeof profile.name === 'string')
          .map((profile) => [String(profile.name), codexRenderDocument(profile)]),
      );
    }
    return renderNativeToml(document);
  }
  validateCodexFeatureDocument(normalized.features, 'settings');
  for (const profile of normalized.profiles) {
    if (profile.native_settings) codexRenderDocument(profile);
    else validateCodexFeatureDocument(asRecord(profile.features), 'settings.profiles');
  }
  const lines: string[] = [];

  for (const key of SCALAR_KEYS) {
    // Legacy top-level `profile = "…"` is now a hard boot error on codex-cli
    // 0.156.1+ ("legacy `profile = "code"` config is no longer supported;
    // use `--profile <name>`"), confirmed live 2026-09-23. `normalized.profile`
    // is kept only for `applyHostModelOverrides`' internal profile routing —
    // it must never reach the rendered TOML.
    if (key === 'profile') continue;
    if (DROPPED_SCALAR_RENDER_KEYS.has(key)) continue;
    addKeyValue(lines, RENAMED_SCALAR_RENDER_KEYS[key] ?? key, normalized[key]);
  }

  if (normalized.notify && normalized.notify.length > 0) {
    addKeyValue(lines, 'notify', normalized.notify);
  }

  if (isPresentRecord(normalized.features)) {
    if (lines.length > 0) lines.push('');
    lines.push('[features]');
    const sortedKeys = Object.keys(normalized.features).sort();
    for (const k of sortedKeys) {
      addKeyValue(lines, k, normalized.features[k]);
    }
  }

  if (isPresentRecord(normalized.notice)) {
    if (lines.length > 0) lines.push('');
    lines.push('[notice]');
    const sortedKeys = Object.keys(normalized.notice).sort();
    for (const k of sortedKeys) {
      addKeyValue(lines, k, normalized.notice[k]);
    }
  }

  // `[security].dangerously_bypass_approvals_and_sandbox` is dead on both
  // sides: no Go wrapper code has ever parsed a `[security]` block
  // (docs/CONFIG_BUILDER.md § Security toggles), and codex-cli 0.156.1
  // now reports it `is ignored.` too (confirmed live, 2026-09-23). Still
  // accepted into `NormalizedSettings.security` for ingest back-compat —
  // never rendered.

  if (isPresentRecord(normalized.sandbox_workspace_write)) {
    if (lines.length > 0) lines.push('');
    lines.push('[sandbox_workspace_write]');
    const sw = normalized.sandbox_workspace_write;
    addKeyValue(lines, 'network_access', sw.network_access);
    addKeyValue(lines, 'exclude_tmpdir_env_var', sw.exclude_tmpdir_env_var);
    addKeyValue(lines, 'exclude_slash_tmp', sw.exclude_slash_tmp);
    addKeyValue(lines, 'writable_roots', sw.writable_roots);
  }

  if (isPresentRecord(normalized.shell_environment_policy)) {
    if (lines.length > 0) lines.push('');
    lines.push('[shell_environment_policy]');
    const sep = normalized.shell_environment_policy;
    for (const [key, value] of Object.entries(sep)) addKeyValue(lines, key, value);
  }

  if (opts.profileTables !== false) {
    for (const profile of sortEntriesByName(normalized.profiles)) {
      const name = normalizeName(profile['name']);
      if (!name) continue;
      if (lines.length > 0) lines.push('');
      lines.push(`[profiles.${tomlBareKey(name)}]`);
      for (const key of SCALAR_KEYS) {
        // `local_provider`/`profile` never applied per-profile. `model_context_window`
        // is top-level-only on codex-cli — nested under a profile it is reported
        // `is ignored.` (confirmed live, 0.156.1, 2026-09-23), same as the
        // always-dropped keys below.
        if (key === 'profile' || key === 'local_provider' || key === 'model_context_window') continue;
        if (DROPPED_SCALAR_RENDER_KEYS.has(key)) continue;
        addKeyValue(lines, key, profile[key]);
      }
      if (isPresentRecord(asRecord(profile['features']))) {
        lines.push('');
        lines.push(`[profiles.${tomlBareKey(name)}.features]`);
        for (const k of Object.keys(asRecord(profile['features'])).sort()) {
          addKeyValue(lines, k, asRecord(profile['features'])[k]);
        }
      }
      // codex-cli has no per-profile `sandbox_workspace_write` table at all: the
      // whole table is reported `is ignored.` (confirmed live, 0.156.1,
      // 2026-09-23), not just an unknown sub-key. `[sandbox_workspace_write]` is
      // top-level only — see above.
    }
  }

  for (const server of sortEntriesByName(normalized.mcp_servers)) {
    const name = normalizeName(server['name']);
    if (!name) continue;
    if (lines.length > 0) lines.push('');
    lines.push(`[mcp_servers.${tomlBareKey(name)}]`);
    for (const [key, value] of Object.entries(server)) {
      if (key !== 'name') addKeyValue(lines, key, value);
    }
  }

  return lines.join('\n') + (lines.length > 0 ? '\n' : '');
}

export function normalizeKimiSettings(raw: unknown, stored = false): NormalizedSettings {
  const input = asRecord(raw);
  const native = normalizeKimiNativeSettings(stored ? migrateStoredKimiNativeSettings(input.native_settings) : input.native_settings);
  const requestedModel = input.model ?? input.default_model ?? native?.default_model?.toString().replace(/^kimi-code\//, '');
  // A retired id heals to its successor (registry `upgradesFrom`).
  const model = normalizeKimiModel(requestedModel) ?? KIMI_DEFAULT_MODEL;
  const thinking = asRecord(native?.thinking);
  const rootEffort = input.reasoning_effort;
  let nativeEffort = thinking.effort;
  const obsoleteHighspeedEffort = (value: unknown) => stored && model === 'kimi-for-coding-highspeed'
    && typeof value === 'string' && ['low', 'high', 'max'].includes(value);
  const normalizedRoot = normalizeKimiEffort(rootEffort, model);
  if (rootEffort != null && normalizedRoot === null && !obsoleteHighspeedEffort(rootEffort))
    throw new ValidationError('settings.reasoning_effort must be supported by the selected Kimi model', { param: 'settings.reasoning_effort' });
  if (nativeEffort !== undefined && nativeEffort !== 'on' && nativeEffort !== 'off'
    && normalizeKimiEffort(nativeEffort, model) === null && !obsoleteHighspeedEffort(nativeEffort))
    throw new ValidationError('settings.native_settings.thinking.effort must be on, off or supported by the selected Kimi model', { param: 'settings.native_settings.thinking.effort' });
  if (obsoleteHighspeedEffort(nativeEffort)) {
    delete thinking.effort;
    nativeEffort = undefined;
  }
  if (normalizedRoot !== null && nativeEffort !== undefined && normalizedRoot !== nativeEffort) {
    if (!stored) throw new ValidationError('settings.native_settings.thinking.effort conflicts with settings.reasoning_effort; author one control or the same value', { param: 'settings.native_settings.thinking.effort' });
    // Historical rendering gave the structured control precedence. Preserve
    // that behavior only in the read projection, never by rewriting history.
    delete thinking.effort;
    nativeEffort = undefined;
  }
  const out = normalizeSettings({ ...input, native_settings: undefined, model: null }, { applyCodexDefaults: false, engine: 'kimi' });
  if (native === undefined) delete out.native_settings;
  else out.native_settings = native;
  out.model = model;
  out.reasoning_effort = normalizedRoot ?? normalizeKimiEffort(nativeEffort, model)
    ?? (nativeEffort === 'on' || nativeEffort === 'off' ? undefined : KIMI_MODEL_DEFAULT_REASONING_EFFORTS[model]);
  if (out.reasoning_effort === undefined) delete out.reasoning_effort;
  if (input.context_window !== undefined && input.context_window !== null && (normalizeKimiContextWindow(input.context_window) === null || Number(input.context_window) > KIMI_MODEL_CONTEXT_WINDOWS[model])) throw new ValidationError('context_window exceeds the selected Kimi model context', { param: 'settings.context_window' });
  out.context_window = normalizeKimiContextWindow(input.context_window) ?? kimiRetiredContextWindow(requestedModel) ?? KIMI_MODEL_CONTEXT_WINDOWS[model];
  out.model_reasoning_effort = null;
  out.profiles = [];
  const mode = input.default_permission_mode ?? input.permissionMode ?? native?.default_permission_mode;
  out.permissionMode = ['manual', 'yolo', 'auto'].includes(String(mode)) ? String(mode) : 'manual';
  return out;
}
export function kimiSettingsDocument(settings: NormalizedSettings, transportMcp = true): Record<string, unknown> {
  const document = structuredClone(settings.native_settings ?? {});
  const model = normalizeKimiModel(settings.model) ?? KIMI_DEFAULT_MODEL;
  document.default_model = `kimi-code/${model}`;
  document.default_permission_mode = settings.permissionMode ?? 'manual';
  document.telemetry = false;
  document.auto_session_title = false;
  document.disable_feedback_survey = true;
  document.providers = { ...asRecord(document.providers), 'managed:kimi-code': { type: 'kimi', base_url: 'https://api.kimi.com/coding/v1', oauth: { storage: 'file', key: 'oauth/kimi-code' } } };
  const models = asRecord(document.models);
  for (const id of KIMI_SUPPORTED_MODELS) {
    const entry = { ...asRecord(models[`kimi-code/${id}`]), provider: 'managed:kimi-code', model: id,
      max_context_size: id === model ? normalizeKimiContextWindow(settings.context_window) ?? KIMI_MODEL_CONTEXT_WINDOWS[id] : KIMI_MODEL_CONTEXT_WINDOWS[id],
      capabilities: [...KIMI_MODEL_CAPABILITIES[id]],
      support_efforts: [...KIMI_MODEL_REASONING_EFFORTS[id]],
    } as Record<string, unknown>;
    const effort = KIMI_MODEL_DEFAULT_REASONING_EFFORTS[id];
    if (effort !== undefined) entry.default_effort = effort;
    else delete entry.default_effort;
    // Native .overrides remain authoritative; unrelated/custom aliases survive.
    models[`kimi-code/${id}`] = entry;
  }
  document.models = models;
  const thinking = { ...asRecord(document.thinking) };
  const effort = normalizeKimiEffort(settings.reasoning_effort, model)
    ?? (thinking.effort === 'on' || thinking.effort === 'off' ? thinking.effort : KIMI_MODEL_DEFAULT_REASONING_EFFORTS[model]);
  if (effort !== undefined) thinking.effort = effort;
  else delete thinking.effort;
  document.thinking = thinking;
  // Sync transport only: the Kimi writer moves this table into mcp.json and
  // removes it before publishing native config.toml.
  if (transportMcp && settings.mcp_servers.length) document.mcp_servers = Object.fromEntries(settings.mcp_servers.map(server => { const { name, http_headers, ...fields } = server; return [String(name), { ...fields, ...(http_headers ? { headers: http_headers } : {}) }]; }));
  return document;
}
export function renderKimiSettings(settings: NormalizedSettings): string { return renderKimiNativeToml(kimiSettingsDocument(settings)); }

export function normalizeGrokSettings(raw: unknown): NormalizedSettings {
  const input = asRecord(raw);
  const native = normalizeGrokNativeSettings(input.native_settings);
  const models = asRecord(input.models);
  const model = normalizeGrokModel(input.model ?? models.default) ?? GROK_DEFAULT_MODEL;
  const out = normalizeSettings(
    { ...input, native_settings: undefined, model: null },
    { applyCodexDefaults: false, engine: 'grok' },
  );
  if (native !== undefined) out.native_settings = native;
  out.model = model;
  out.reasoning_effort =
    normalizeGrokEffort(input.reasoning_effort ?? models.default_reasoning_effort, model) ??
    GROK_MODEL_DEFAULT_REASONING_EFFORTS[model];
  for (const [name, settings] of Object.entries(asRecord(native?.model))) {
    const nativeWindow = asRecord(settings).context_window;
    if (GROK_SUPPORTED_MODELS.some(model => model === name)
      && nativeWindow !== undefined && !normalizeGrokContextWindow(nativeWindow)) {
      throw new ValidationError('native_settings.model: unsupported subscription context window', {
        param: `settings.native_settings.model.${name}.context_window`,
      });
    }
  }
  // Native values and fallback defaults stay in their original layer. Persisting
  // a derived copy here would shadow later native edits and resurrect deletions.
  const contextWindow = normalizeGrokContextWindow(input.context_window);
  if (contextWindow !== null) out.context_window = contextWindow;
  out.model_reasoning_effort = null;
  out.profiles = [];
  // Grok's native `[ui].permission_mode`; posture writes it, an operator template may too.
  delete out.permissionMode;
  const mode = normalizeName(
    input.permission_mode ?? asRecord(input.ui).permission_mode ?? input.permissionMode,
  );
  if (mode !== null && (GROK_PERMISSION_MODES as readonly string[]).includes(mode)) out.permissionMode = mode;
  return out;
}

/** Values Grok Build 1.0.46 accepts for `[ui].permission_mode`. */
export const GROK_PERMISSION_MODES = ['default', 'ask', 'auto', 'always-approve'] as const;

/** Native settings first; structured controls, host posture and fleet MCP win. */
function withGrokNativeMcp(settings: NormalizedSettings): NormalizedSettings {
  const nativeServers = Object.entries(asRecord(settings.native_settings?.mcp_servers)).map(
    ([name, server]) => ({ ...asRecord(server), name }),
  );
  const explicitNames = new Set(settings.mcp_servers.map((server) => server.name));
  return {
    ...settings,
    mcp_servers: [
      ...nativeServers.filter((server) => !explicitNames.has(server.name)),
      ...settings.mcp_servers,
    ],
  };
}

function grokSettingsDocument(input: NormalizedSettings, includeNativeMcp = true): Record<string, unknown> {
  const settings = includeNativeMcp ? withGrokNativeMcp(input) : input;
  const document = structuredClone(settings.native_settings ?? {});
  document.models = {
    ...asRecord(document.models),
    default: settings.model ?? GROK_DEFAULT_MODEL,
    default_reasoning_effort: settings.reasoning_effort,
  };
  const model = settings.model ?? GROK_DEFAULT_MODEL;
  const nativeModel = asRecord(asRecord(document.model)[model]);
  document.model = {
    ...asRecord(document.model),
    [model]: {
      ...nativeModel,
      context_window: settings.context_window ?? nativeModel.context_window ?? GROK_DEFAULT_CONTEXT_WINDOW,
    },
  };
  if (settings.permissionMode) {
    document.ui = { ...asRecord(document.ui), permission_mode: settings.permissionMode };
  }
  // Rebuild after the ephemeral native/structured merge and managed injection.
  // Never persist native definitions a second time in the structured list:
  // a later JSON-editor change/removal must not resurrect that stale copy.
  delete document.mcp_servers;
  const servers: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const server of sortEntriesByName(settings.mcp_servers)) {
    const name = normalizeName(server.name);
    if (!name) continue;
    const { name: _name, http_headers: headers, ...fields } = server;
    if (headers !== undefined && fields.headers === undefined) fields.headers = headers;
    servers[name] = fields;
  }
  if (Object.keys(servers).length) {
    // The existing structured editor and managed entries use the same native
    // contract as the JSON editor; neither may emit unknown provider fields.
    document.mcp_servers = normalizeGrokNativeSettings({ mcp_servers: servers })!.mcp_servers;
  }
  return document;
}

export function renderGrokSettings(settings: NormalizedSettings): string {
  return renderGrokNativeToml(grokSettingsDocument(settings));
}

/** Compose native settings with explicit structured controls taking precedence. */
function codexRenderDocument(settings: Record<string, unknown>): Record<string, unknown> {
  const native = nativeRecord(settings.native_settings);
  const overlay: Record<string, unknown> = {};
  for (const key of SCALAR_KEYS) {
    if (key === 'profile' || DROPPED_SCALAR_RENDER_KEYS.has(key)) continue;
    if (settings[key] !== null && settings[key] !== undefined) {
      overlay[RENAMED_SCALAR_RENDER_KEYS[key] ?? key] = settings[key];
    }
  }
  if (Array.isArray(settings.notify) && settings.notify.length > 0) overlay.notify = settings.notify;
  for (const key of ['features', 'notice', 'sandbox_workspace_write', 'shell_environment_policy']) {
    if (isPresentRecord(nativeRecord(settings[key]))) overlay[key] = settings[key];
  }
  const document = mergeNativeSettings(native, overlay);
  document.mcp_servers = Object.fromEntries(
    codexMcpServers(settings).map((server) => {
      const { name, ...entry } = server;
      return [String(name), entry];
    }),
  );
  if (Object.keys(nativeRecord(document.mcp_servers)).length === 0) delete document.mcp_servers;
  validateCodexConfigDocument(document);
  return document;
}

/** Real tables/array tables keep later managed TOML appends valid. */
function renderNativeToml(document: Record<string, unknown>): string {
  const lines: string[] = [];
  function table(value: Record<string, unknown>, path: string[]): void {
    const entries = Object.entries(value);
    for (const [key, entry] of entries) {
      const object = entry !== null && typeof entry === 'object' && !Array.isArray(entry);
      const objectArray =
        Array.isArray(entry) &&
        entry.length > 0 &&
        entry.every((item) => item && typeof item === 'object' && !Array.isArray(item));
      if (!object && !objectArray) addKeyValue(lines, key, entry);
    }
    for (const [key, entry] of entries) {
      const nextPath = [...path, key];
      const header = nextPath.map(tomlBareKey).join('.');
      if (entry !== null && typeof entry === 'object' && !Array.isArray(entry)) {
        lines.push('', `[${header}]`);
        table(entry as Record<string, unknown>, nextPath);
      } else if (
        Array.isArray(entry) &&
        entry.length > 0 &&
        entry.every((item) => item && typeof item === 'object' && !Array.isArray(item))
      ) {
        for (const item of entry) {
          lines.push('', `[[${header}]]`);
          table(item as Record<string, unknown>, nextPath);
        }
      }
    }
  }
  table(document, []);
  return lines.join('\n').replace(/^\n/, '') + (lines.length > 0 ? '\n' : '');
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function normalizeName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

function sortEntriesByName(entries: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  return [...entries].sort((a, b) => {
    const an = normalizeName(a['name']) ?? '';
    const bn = normalizeName(b['name']) ?? '';
    return an.localeCompare(bn);
  });
}

export interface HostRenderOptions {
  settings: unknown;
  host: Host | null;
  baseUrl: string | null | undefined;
  apiKey: string | null | undefined;
  engine?: Engine;
  modelPolicy?: ModelPolicy;
  managedMcpToken?: string | null;
  home?: string | null;
  username?: string | null;
  /** Effective global + secure-host gate for the local agent transport. */
  agentMessagingEnabled?: boolean;
  /** Resolved security posture for this host. Omitted leaves the template untouched. */
  securityLevels?: SecurityLevels | null;
  /** Fleet response-verbosity level (Claude only). 0/omitted leaves `outputStyle` untouched. */
  responseVerbosityLevel?: ResponseVerbosityLevel;
}

export function renderTomlForHost(opts: HostRenderOptions): RenderResult {
  const engine = opts.engine ?? ENGINE_CODEX;
  // Host-blind saves heal every retired id; a host whose Codex is below the
  // successor's floor keeps the stored id (codexModelUpgradesForHost).
  const codexUpgrades = engine === ENGINE_CODEX ? codexModelUpgradesForHost(opts.host) : undefined;
  // Root, native and profile layers at once, so sidecars inherit the omission.
  const settings = engine === ENGINE_CODEX ? omitCodexRemovedPaths(opts.settings, opts.host?.clientVersion) : opts.settings;
  assertNativeConfigSupport(settings, opts.host, engine);
  const settingsWithOverrides = applyPostureToSettings(
    applyHostModelOverrides(asRecord(settings), opts.host, engine),
    opts.securityLevels,
    engine,
  );
  if (engine === ENGINE_CODEX) assertCodexSettingsModelSupport(settingsWithOverrides, opts.host, opts.modelPolicy);
  if (engine === ENGINE_CLAUDE) assertClaudeSettingsModelSupport(settingsWithOverrides, opts.host, opts.modelPolicy);
  const normalized =
    engine === ENGINE_KIMI ? normalizeKimiSettings(settingsWithOverrides, true) : engine === ENGINE_GROK
      ? normalizeGrokSettings(settingsWithOverrides)
      : normalizeSettings(settingsWithOverrides, { applyCodexDefaults: engine === ENGINE_CODEX, engine, codexUpgrades });
  let withManaged = injectManagedMcp(engine === ENGINE_GROK ? withGrokNativeMcp(normalized) : normalized, {
    host: opts.host,
    baseUrl: opts.baseUrl,
    apiKey: opts.apiKey,
    engine,
    managedMcpToken: opts.managedMcpToken,
    agentMessagingEnabled: opts.agentMessagingEnabled,
  });
  const managedServerName = ENGINE_COMMANDS[engine];
  const managedMcpInjected = withManaged.mcp_servers.some(
    (server) => normalizeName(server['name'])?.toLowerCase() === managedServerName,
  );
  if (engine === ENGINE_CODEX && managedMcpInjected)
    withManaged = injectManagedCodexNativeSkillPolicy(withManaged);
  const profileFiles = engine === ENGINE_CODEX && codexUsesProfileFiles(opts.host?.clientVersion);
  let content =
    engine === ENGINE_KIMI ? renderKimiSettings(withManaged) : engine === ENGINE_GROK
      ? renderGrokNativeToml(grokSettingsDocument(withManaged, false))
      : engine === ENGINE_CLAUDE
        ? renderClaudeSettings(withManaged)
        : renderToml(withManaged, { profileTables: !profileFiles });
  const profiles: RenderedProfile[] | undefined = profileFiles
    ? sortEntriesByName(withManaged.profiles).flatMap((profile) => {
        const name = normalizeName(profile['name']);
        if (!name || !PROFILE_FILE_NAME.test(name)) return [];
        let body: string;
        if (profile.native_settings) {
          const profileInput = applyPostureToSettings(
            applyHostModelOverrides(
              { ...profile, profiles: [], orchestrator_mcp_enabled: normalized.orchestrator_mcp_enabled },
              opts.host,
              ENGINE_CODEX,
            ),
            opts.securityLevels,
            ENGINE_CODEX,
          );
          let profileSettings = injectManagedMcp(
            normalizeSettings(profileInput, { applyCodexDefaults: false, engine: ENGINE_CODEX, codexUpgrades }),
            { ...opts, engine: ENGINE_CODEX },
          );
          if (managedMcpInjected) profileSettings = injectManagedCodexNativeSkillPolicy(profileSettings);
          body = injectTrustedProjectToml(
            renderToml(profileSettings),
            normalizeHomePath(opts.home, opts.username),
          );
        } else {
          body = renderProfileToml(profile);
        }
        return [{ name, sha256: createHash('sha256').update(body).digest('hex'), content: body }];
      })
    : undefined;
  if (engine === ENGINE_CODEX) {
    if (managedMcpInjected && !withManaged.native_settings)
      content = injectManagedCodexSkillPolicyToml(content);
    content = injectTrustedProjectToml(content, normalizeHomePath(opts.home, opts.username));
  }
  const grokOwnedPaths =
    engine === ENGINE_GROK ? grokNativeOwnedPaths(grokSettingsDocument(withManaged, false)) : engine === ENGINE_KIMI ? kimiNativeOwnedPaths(kimiSettingsDocument(withManaged)) : undefined;
  if (
    engine === ENGINE_GROK && grokOwnedPaths?.some((path) => path.startsWith('json:')) &&
    opts.host &&
    (!opts.host.grokWrapperVersion || versionCompare(opts.host.grokWrapperVersion, '0.9.66') < 0)
  ) {
    throw new ValidationError(
      'These Grok native settings require cxx 0.9.66 or newer for exact config ownership; update the wrapper first',
      { param: 'settings.native_settings' },
    );
  }
  return {
    content,
    sha256: createHash('sha256').update(content).digest('hex'),
    size_bytes: Buffer.byteLength(content, 'utf8'),
    settings: engine === ENGINE_KIMI ? withManaged : normalized,
    ...(profiles !== undefined && { profiles }),
    ...(grokOwnedPaths !== undefined && { owned_paths: grokOwnedPaths }),
  };
}

/**
 * Fleet Skills are authoritative whenever the managed orchestrator MCP is
 * usable. Suppress Codex's built-in local creator in that exact case so its
 * higher-priority implicit trigger cannot bypass MCP discovery. Name matching
 * is supported by every Codex version admitted by the fleet floor and avoids
 * assuming the host's effective CODEX_HOME path.
 */
function injectManagedCodexNativeSkillPolicy(settings: NormalizedSettings): NormalizedSettings {
  const native = settings.native_settings;
  if (!native) return settings;
  const skills = nativeRecord(native.skills);
  const configs = Array.isArray(skills.config) ? skills.config : [];
  return {
    ...settings,
    native_settings: {
      ...native,
      skills: {
        ...skills,
        config: [
          ...configs.filter((config) => nativeRecord(config).name !== 'skill-creator'),
          { name: 'skill-creator', enabled: false },
        ],
      },
    },
  };
}

export function injectManagedCodexSkillPolicyToml(content: string): string {
  const stanza = '[[skills.config]]\nname = "skill-creator"\nenabled = false\n';
  if (content.includes(stanza)) return content;
  if (content.trim() === '') return stanza;
  return content.replace(/\s*$/, '\n\n') + stanza;
}

/**
 * Layer the host's resolved security posture over the fleet template, right
 * where `applyHostModelOverrides` layers its model columns: before
 * normalization, at bake time, per host.
 *
 * Deliberately an overlay rather than a write back into the stored document.
 * `docs/CONFIG_BUILDER.md` warns against a second editable owner of
 * `config.toml`, and with several profiles pointing at one fleet document there
 * is no sensible answer to "whose values get stored". Nothing is stored: the
 * operator's template stays theirs, and posture wins for the keys it claims —
 * the same ownership model as the Claude `owned_paths` merge.
 *
 * Note what is NOT emitted: `[security].dangerously_bypass_approvals_and_sandbox`.
 * The server renders that key today but no Go code parses it, and the wrapper
 * reads a *signed* `engine_options` variant the baker never emits. Deriving it
 * would be a level that claims to unlock something and silently does nothing.
 * At the top of the scale `approval_policy = never` plus
 * `sandbox_mode = danger-full-access` carry the grant through keys Codex reads.
 */
/** The mode a root host is served when its posture asks for a bypass it cannot boot with. */
export const ROOT_CLAMPED_CLAUDE_PERMISSION_MODE = 'auto';

export interface ClaudePermissionClamp {
  from: string;
  to: string;
  username: string;
}

/**
 * Refuse to serve a root host a permission mode Claude will not start in.
 *
 * Claude Code exits immediately when the resolved mode is `bypassPermissions` and the
 * process is running as root or under sudo:
 *
 *     --dangerously-skip-permissions cannot be used with root/sudo privileges
 *     for security reasons
 *
 * That check is deliberate and has no supported override -- no environment variable and
 * no flag. It is skipped only inside a sandbox Claude Code recognises, and the upstream
 * recommendation is to run as a non-root user instead. So a root host handed
 * `bypassPermissions` does not get a permissive agent; it gets an agent that cannot
 * launch at all, and the failure is invisible: a relay-booted peer dies before it can
 * report anything and its delivery goes terminally `ambiguous`, which reads exactly like
 * a peer that chose not to answer.
 *
 * `auto` is the substitute because it is what upstream recommends in place of a bypass
 * -- reads and working-directory edits are auto-approved and everything else is vetted
 * by a classifier rather than a prompt, so an unattended run still works. It is also
 * already this fleet's default mode, so it is not a new posture for anyone.
 *
 * This is a *delivery* constraint, not a posture change. `securityLevelEnforcement`
 * still reports that the posture asks for `bypassPermissions`, and a non-root host still
 * receives it. Folding this into the posture mapping instead would break its
 * monotonicity guarantee and would lie about what the operator selected.
 *
 * Keyed on the username the wrapper sends with each sync, which is exactly the user
 * whose `~/.claude/settings.json` this render becomes. An older wrapper sends no
 * username; that is treated as non-root and left alone, so an unidentified host is never
 * silently weakened. Those hosts stay broken as they are today, and `clx doctor` names
 * the reason host-side, where the uid is known for certain rather than asserted.
 */
export function clampClaudePermissionModeForUser(
  settings: Record<string, unknown>,
  username: string | null | undefined,
): { settings: Record<string, unknown>; clamped: ClaudePermissionClamp | null } {
  const user = normalizeName(username ?? null);
  if (user !== 'root') return { settings, clamped: null };
  const mode =
    normalizeName(settings['permissionMode']) ??
    normalizeName(asRecord(asRecord(settings['native_settings'])['permissions'])['defaultMode']);
  if (mode !== 'bypassPermissions') return { settings, clamped: null };
  return {
    settings: { ...settings, permissionMode: ROOT_CLAMPED_CLAUDE_PERMISSION_MODE },
    clamped: { from: mode, to: ROOT_CLAMPED_CLAUDE_PERMISSION_MODE, username: user },
  };
}

export function applyPostureToSettings(
  settings: Record<string, unknown>,
  levels: SecurityLevels | null | undefined,
  engine: Engine = ENGINE_CODEX,
): Record<string, unknown> {
  if (!levels) return settings;
  const derived = securityLevelEnforcement(levels);
  const out = { ...settings };

  if (engine === ENGINE_KIMI) {
    out['default_permission_mode'] = derived.kimi.permission_mode.value;
    return out;
  }
  if (engine === ENGINE_GROK) {
    out['permission_mode'] = derived.grok.permission_mode.value;
    return out;
  }

  if (engine === ENGINE_CLAUDE) {
    out['permissionMode'] = derived.claude.permission_mode.value;
    return out;
  }

  if (settings.native_settings) {
    const native = { ...nativeRecord(settings.native_settings) };
    // A selected permission profile supersedes legacy sandbox_mode upstream.
    // The host posture owns that decision, so leave declarations but clear the selector.
    delete native.default_permissions;
    native.approvals_reviewer = derived.codex.guardian_approval.value ? 'auto_review' : 'user';
    out.native_settings = native;
  }

  out['approval_policy'] = derived.codex.approval_policy.value;
  out['sandbox_mode'] = derived.codex.sandbox_mode.value;
  out['web_search'] = derived.codex.web_search.value;

  // Merge rather than replace: the operator's writable_roots and exclusions are
  // theirs, and posture only claims the network switch.
  const workspace = asRecord(out['sandbox_workspace_write']);
  out['sandbox_workspace_write'] = {
    ...workspace,
    network_access: derived.codex.network_access.value,
  };

  const features = asRecord(out['features']);
  out['features'] = {
    ...features,
    guardian_approval: derived.codex.guardian_approval.value,
  };

  return out;
}

function applyHostModelOverrides(
  settings: Record<string, unknown>,
  host: Host | null,
  engine: Engine = ENGINE_CODEX,
): Record<string, unknown> {
  if (!host) return settings;
  if (engine === ENGINE_GROK) {
    const out = { ...settings };
    const model =
      normalizeGrokModel(host.grokModelOverride) ?? normalizeGrokModel(out.model) ?? GROK_DEFAULT_MODEL;
    out.model = model;
    out.reasoning_effort =
      normalizeGrokEffort(host.grokReasoningEffortOverride, model) ??
      normalizeGrokEffort(out.reasoning_effort, model) ??
      GROK_MODEL_DEFAULT_REASONING_EFFORTS[model];
    return out;
  }
  if (engine === ENGINE_KIMI) {
    const out = { ...settings };
    const model =
      normalizeKimiModel(host.kimiModelOverride) ?? normalizeKimiModel(out.model) ?? KIMI_DEFAULT_MODEL;
    // A retired override (K3 256K) keeps its window when the fleet stored none.
    const retiredWindow = normalizeKimiModel(host.kimiModelOverride) ? kimiRetiredContextWindow(host.kimiModelOverride) : null;
    if (retiredWindow !== null && out.context_window == null) out.context_window = retiredWindow;
    out.model = model;
    const effort = normalizeKimiEffort(host.kimiReasoningEffortOverride, model);
    // Without an explicit host effort, preserve both the structured input and
    // native on/off for the stored normalizer; do not invent a root override.
    if (effort !== null) out.reasoning_effort = effort;
    return out;
  }
  // Claude reads model/effort overrides from the claude_* columns. Unlike
  // Codex, Claude has no profile layer, so the overrides apply at the root.
  if (engine === ENGINE_CLAUDE) {
    const out = { ...settings };
    const claudeModel = normalizeClaudeModel(host.claudeModelOverride ?? null);
    const effectiveModel = claudeModel ?? normalizeClaudeModel(out['model']);
    const explicitEffort = normalizeClaudeEffortLevel(
      host.claudeReasoningEffortOverride ?? null,
      effectiveModel,
    );
    if (claudeModel !== null) {
      out['model'] = claudeModel;
      const effortLevel =
        explicitEffort ??
        modelEntry(CLAUDE_MODEL_DEFAULT_REASONING_EFFORTS, claudeCanonicalModelId(claudeModel)) ??
        null;
      if (effortLevel === null) delete out['effortLevel'];
      else out['effortLevel'] = effortLevel;
    } else if (explicitEffort !== null) {
      out['effortLevel'] = explicitEffort;
    }
    return out;
  }
  const out = { ...settings };
  const upgrades = codexModelUpgradesForHost(host);
  const rawModelOverride = host.modelOverride ?? null;
  const modelOverride = normalizeStoredModel(rawModelOverride, upgrades);
  const effectiveModel = modelOverride ?? normalizeStoredModel(out['model'], upgrades);
  const effortOverrideRaw = normalizeReasoningEffort(host.reasoningEffortOverride ?? null);
  const effortOverride =
    modelOverride !== null
      ? (normalizeStoredCodexEffort(effortOverrideRaw, rawModelOverride, upgrades) ??
        defaultCodexReasoningEffortForModel(modelOverride))
      : normalizeReasoningEffortForModel(effortOverrideRaw, effectiveModel);

  if (modelOverride !== null) out['model'] = modelOverride;
  if (effortOverride !== null) out['model_reasoning_effort'] = effortOverride;
  else if (modelOverride !== null) delete out['model_reasoning_effort'];

  const activeProfile = normalizeName(out['profile']);
  const profiles = Array.isArray(out['profiles']) ? out['profiles'] : null;
  if (activeProfile && profiles) {
    out['profiles'] = profiles.map((entry) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
      const profile = { ...(entry as Record<string, unknown>) };
      if (normalizeName(profile['name']) !== activeProfile) return profile;
      const profileModel = modelOverride ?? normalizeStoredModel(profile['model'], upgrades) ?? effectiveModel;
      const profileEffort =
        modelOverride !== null
          ? effortOverride
          : normalizeReasoningEffortForModel(effortOverrideRaw, profileModel);
      if (modelOverride !== null) profile['model'] = modelOverride;
      if (profileEffort !== null) profile['model_reasoning_effort'] = profileEffort;
      else if (modelOverride !== null) delete profile['model_reasoning_effort'];
      return profile;
    });
  }
  return out;
}

const COMMUNICATOR_MCP_MIN_WRAPPER = '0.9.71';

// versionCompare is intentionally loose. A legacy shell wrapper reports a
// calendar date (`2025.11.03`) or `dev`, and those must not look newer than
// cxx 0.9.71. Only a bakery release qualifies. A year-sized major is still a
// date when the day is not zero-padded (`2025.11.3`).
function communicatorWrapperReady(version: string | null | undefined): boolean {
  const trimmed = (version ?? '').trim();
  if (!isSafeVersion(trimmed)) return false;
  const comparable = trimmed.replace(/^v/, '').split('+')[0] ?? '';
  const major = Number(comparable.split('.')[0]);
  if (!Number.isInteger(major) || major > 99) return false;
  return versionCompare(comparable, COMMUNICATOR_MCP_MIN_WRAPPER) >= 0;
}

function injectManagedMcp(
  settings: NormalizedSettings,
  opts: {
    host: Host | null;
    baseUrl: string | null | undefined;
    apiKey: string | null | undefined;
    engine: Engine;
    managedMcpToken?: string | null;
    agentMessagingEnabled?: boolean;
  },
): NormalizedSettings {
  const availability = managedMcpAvailability({
    settings,
    host: opts.host,
    baseUrl: opts.baseUrl,
    apiKey: opts.apiKey,
  });
  const managedNames = new Set<string>();
  const managedEntries: Array<Record<string, unknown>> = [];
  if (availability.enabled) {
    const base = normalizeName(opts.baseUrl ?? null)!.replace(/\/+$/, '');
    const key = normalizeName(opts.apiKey ?? null)!;
    const secure = opts.host ? Boolean(opts.host.secure) : true;
    const bearerToken = secure ? key : normalizeName(opts.managedMcpToken ?? null);
    if (bearerToken) {
      const name = ENGINE_COMMANDS[opts.engine];
      const wrapperVersion =
        opts.engine === ENGINE_CLAUDE
          ? opts.host?.claudeWrapperVersion
          : opts.engine === ENGINE_KIMI ? opts.host?.kimiWrapperVersion : opts.engine === ENGINE_GROK
            ? opts.host?.grokWrapperVersion
            : opts.host?.wrapperVersion;
      const communicator = communicatorWrapperReady(wrapperVersion);
      managedEntries.push(
        communicator
          ? {
              name,
              command: 'cxx',
              args: ['communicator', 'mcp', opts.engine],
              env: { CXX_MCP_BEARER: bearerToken },
              // Codex filters inherited MCP environments; the private socket
              // binds native-owned tools without putting bridge tokens in config.
              ...(opts.engine === ENGINE_CODEX ? { env_vars: ['CXX_AGENT_PORTAL_SOCKET'] } : {}),
              startup_timeout_sec: 30,
            }
          : {
              name,
              url: `${base}/mcp`,
              http_headers: { Authorization: `Bearer ${bearerToken}`, 'X-Engine': opts.engine },
              startup_timeout_sec: 30,
            },
      );
      for (const reserved of opts.engine !== ENGINE_CODEX
        ? ['codex-memory', 'codex-orchestrator', 'cdx', 'clx', 'cgx']
        : ['codex-memory', 'codex-orchestrator', 'cdx']) {
        managedNames.add(reserved);
      }
    }
  }
  // BrowserOS is a local host capability and needs no fleet MCP bearer.
  if (opts.host?.browserosMcpEnabled === 1) {
    managedNames.add('browseros');
    managedEntries.push({
      name: 'browseros',
      url: 'http://127.0.0.1:9000/mcp',
      startup_timeout_sec: 30,
    });
  }
  // Provisioning, not authorization. The MCP server is injected whenever the
  // fleet switch is on so the agent_* tools are stably present; an insecure
  // host's calls are authorized per operation against its allowed window,
  // which would otherwise add and remove tools every few minutes.
  const agentMessagingEnabled = opts.agentMessagingEnabled === true;
  if (agentMessagingEnabled) {
    // The name stays managed on both engines so an operator-configured entry of
    // the same name never reaches a host. Only Codex gets the entry itself:
    // `clx` now ships the same stdio server inside its per-launch `cxx-receiver`
    // plugin, because a plugin-provided server is the only kind Claude Code will
    // register as a channel without the development-channels confirmation. A
    // second, identically-named user-scope entry would duplicate all eighteen
    // tools across two processes, only one of which holds the delivery lease.
    managedNames.add('cxx-agent');
    if (opts.engine !== ENGINE_CLAUDE) {
      managedEntries.push({
        name: 'cxx-agent',
        command: 'cxx',
        args: ['agent', 'mcp'],
        startup_timeout_sec: 30,
        tool_timeout_sec: 35,
      });
    }
  }
  let effective = settings;
  if (opts.engine === ENGINE_CODEX && settings.native_settings) {
    const native = { ...settings.native_settings };
    delete native.mcp_servers;
    // Keep the merged servers ephemeral and remove the native source before
    // rendering, so a filtered managed name cannot be resurrected by a merge.
    effective = {
      ...settings,
      native_settings: native,
      mcp_servers: codexMcpServers(settings as unknown as Record<string, unknown>),
    };
  }
  if (managedEntries.length === 0) return effective;
  const filtered = effective.mcp_servers.filter((server) => {
    const name = normalizeName(server['name']);
    return !name || !managedNames.has(name.toLowerCase());
  });
  return { ...effective, mcp_servers: [...managedEntries, ...filtered] };
}

export interface ManagedMcpAvailability {
  enabled: boolean;
  reason: 'ok' | 'mcp_disabled' | 'service_unavailable';
}

/**
 * Whether the fleet-managed orchestrator MCP entry is enabled and can be
 * provisioned for a host on its next config sync.
 *
 * Keep this predicate shared with the AGENTS/CLAUDE feature supplement: a
 * document must never advertise MCP-backed capabilities when the matching
 * client settings cannot contain the managed MCP server. An insecure host
 * intentionally qualifies without passing its ephemeral bearer here: the
 * config-sync caller mints that bearer immediately before rendering, while
 * feature activation itself depends on the stable URL/key/toggle inputs.
 */
export function managedMcpAvailability(opts: {
  settings: NormalizedSettings;
  host: Host | null;
  baseUrl: string | null | undefined;
  apiKey: string | null | undefined;
}): ManagedMcpAvailability {
  if (opts.settings.orchestrator_mcp_enabled === false) {
    return { enabled: false, reason: 'mcp_disabled' };
  }
  const base = normalizeName(opts.baseUrl ?? null);
  const key = normalizeName(opts.apiKey ?? null);
  if (!base || !key) {
    return { enabled: false, reason: 'service_unavailable' };
  }
  return { enabled: true, reason: 'ok' };
}

function buildClaudeMcpServers(settings: NormalizedSettings): Record<string, unknown> {
  const servers: Record<string, unknown> = {};
  for (const entry of settings.mcp_servers) {
    const name = normalizeName(entry['name']);
    if (!name || entry['enabled'] === false) continue;
    const url = normalizeName(entry['url']);
    if (url) {
      const server: Record<string, unknown> = { type: 'http', url };
      const headers = asRecord(entry['http_headers']);
      if (Object.keys(headers).length > 0) server['headers'] = headers;
      servers[name] = server;
      continue;
    }
    const command = normalizeName(entry['command']);
    if (!command) continue;
    const server: Record<string, unknown> = { command };
    if (Array.isArray(entry['args'])) server['args'] = entry['args'];
    if (isPresentRecord(asRecord(entry['env']))) server['env'] = entry['env'];
    servers[name] = server;
  }
  return servers;
}

/** Project the fleet's abstract effort onto Claude's canonical per-model key.
 * A `[1m]` selection keys modelSettings by its catalog id; `model` keeps the suffix.
 * Top-level user effortLevel is ignored by Opus 5.5 and newer releases.
 * Copy both object levels so rendering never mutates the persisted native sidecar.
 */
function withClaudeModelEffort(settings: NormalizedSettings): Record<string, unknown> {
  const result: Record<string, unknown> = { ...settings.native_settings };
  // Explicit false is owned even when the template omits fastMode: omitting it
  // would allow a foreign local true to reactivate the deprecated combination.
  if (claudeSettingsFastModeDeprecated(settings)) result['fastMode'] = false;
  if (settings.model && settings.effortLevel) {
    const canonical = claudeCanonicalModelId(settings.model);
    const models = { ...asRecord(result['modelSettings']) };
    models[canonical] = { ...asRecord(models[canonical]), effortLevel: settings.effortLevel };
    result['modelSettings'] = models;
    if (claudeSupportsLegacyUserEffort(canonical)) result['effortLevel'] = settings.effortLevel;
  }
  return result;
}

// Legacy full-file render (wholesale overwrite path for old clx wrappers).
function renderClaudeSettings(settings: NormalizedSettings): string {
  const result = withClaudeModelEffort(settings);
  if (settings.model) result['model'] = settings.model;
  const servers = buildClaudeMcpServers(settings);
  if (Object.keys(servers).length > 0) result['mcpServers'] = servers;
  if (settings.env) result['env'] = { ...asRecord(result['env']), ...settings.env };
  if (settings.statusLine)
    result['statusLine'] = { ...asRecord(result['statusLine']), ...settings.statusLine };
  if (settings.hooks) result['hooks'] = { ...asRecord(result['hooks']), ...settings.hooks };
  const perms: Record<string, unknown> = { ...asRecord(result['permissions']) };
  if (settings.permissions) {
    for (const bucket of ['allow', 'ask', 'deny'] as const) {
      const arr = settings.permissions[bucket];
      if (arr && arr.length > 0) perms[bucket] = arr;
    }
  }
  // Claude Code reads the default permission mode from `permissions.defaultMode`
  // (a top-level `permissionMode` key is ignored). Always emit it so the fleet
  // default (`auto`) lands even when no rules are configured.
  perms['defaultMode'] = settings.permissionMode ?? perms['defaultMode'] ?? DEFAULT_CLAUDE_PERMISSION_MODE;
  result['permissions'] = perms;
  return JSON.stringify(result, null, 2) + '\n';
}

/**
 * Partial Claude settings.json for the deep-merge wrapper path: emits ONLY the
 * fleet-managed keys plus the leaf-granular `owned_paths` list the wrapper uses
 * to add/update/remove exactly those keys without clobbering user-owned keys.
 * `owned_paths` deliberately includes the legacy `model` + each managed
 * `mcpServers.<name>` so the first merge reconciles (not duplicates) them.
 */
/**
 * The memory tools an agent needs to CURATE rather than merely read. Listing,
 * searching, and reading are deliberately absent: they were already allowed, and
 * that asymmetry is the problem being fixed, not a pattern to extend.
 *
 * Every name must be a tool `mcp-tools.ts` registers; the rename guard is
 * `test/unit/services/mcp-tool-name-liveness.test.ts`.
 */
export const CURATION_TOOLS = [
  'feedback_submit',
  'feedback_claim',
  'feedback_update',
  'shared_memory_write',
  'shared_memory_append',
  'shared_memory_replace',
  'shared_memory_delete',
  'project_memory_upsert',
  'project_memory_replace',
  'project_memory_delete',
  // Same asymmetry again, on the project lifecycle. Reading a project was
  // already allowed; the calls that let an agent finish one were not. A prompt
  // on `project_archive` lands on an agent that has just done the work and is
  // trying to close the book, and a prompt on `project_feedback_update` is what
  // turns a review inbox into a list nobody triages. `project_update` is how a
  // project's `about` block stops saying something that stopped being true.
  'project_update',
  'project_archive',
  'project_unarchive',
  'project_feedback_update',
  // Same asymmetry, one surface over: `transfer_list`, `transfer_get` and
  // `transfer_info` read and were already allowed, while putting a file into
  // the pool and taking it back out again are the two calls a handoff actually
  // needs. A prompt on `transfer_put` lands on an agent mid-task with a file it
  // cannot hand over; a prompt on `transfer_delete` is what turns "clean up
  // after yourself" into "leave it to expire". The module is off by default and
  // an operator switch still gates the whole surface, so this widens nothing on
  // a fleet that has not asked for it.
  'transfer_put',
  'transfer_delete',
  // Slop jobs: a review loop is create, put, run, re-put, re-run, close. A
  // prompt on each step turns a self-check into an interrogation; the job is
  // confined to its project and expires after 24 h on its own.
  'slop_job_create',
  'slop_job_put',
  'slop_job_import',
  'slop_job_describe',
  'slop_job_run',
  'slop_job_close',
] as const;

/**
 * The ringer: the two hooks that let an attached session find out it is being
 * called.
 *
 * An interactive agent has no interrupt -- it exists only during a turn -- so a
 * message addressed to an attached session sits queued until it expires and
 * neither side ever learns a call was placed. The relay cannot cover this gap
 * either: it deliberately skips any address whose wrapper is attached. The two
 * turn boundaries these hooks sit on are therefore the only moments at which a
 * notification can land at all.
 *
 * `cxx` resolves on PATH exactly as the managed `cxx-agent` MCP entry already
 * assumes. Two details are load-bearing:
 *
 * - `|| true` is not decoration. A `Stop` hook that exits non-zero *blocks the
 *   turn* with its stderr as feedback, so a wrapper too old to know `agent poll`
 *   would wedge every turn on an unknown-command error. Forcing exit 0 makes the
 *   hook a no-op on any wrapper that cannot serve it, which is what lets this
 *   ship without version-gating.
 * - `cxx agent poll` prints nothing when it has nothing to report or cannot
 *   reach the orchestrator, and empty stdout with exit 0 means "no decision".
 *   An unreachable server therefore costs one process spawn per turn boundary
 *   and changes nothing else.
 *
 * Codex gets no equivalent because it has no hook surface; a Codex peer is
 * reachable only while it is actively listening.
 */
function managedRingerHooks(): Record<string, unknown[]> {
  const ring = (event: string) => [
    {
      hooks: [
        { type: 'command', command: `cxx agent poll --hook ${event} 2>/dev/null || true`, timeout: 10 },
      ],
    },
  ];
  return { Stop: ring('Stop'), UserPromptSubmit: ring('UserPromptSubmit') };
}

/**
 * The wrapper's own CLI, pre-approved.
 *
 * `clx` and `cxx` are the same managed binary this session is already running
 * inside, and its subcommands are how an agent inspects the fleet it belongs to
 * — `cxx agent doctor`, `clx auth status`, `cxx portal notify`. Prompting for
 * them asks the operator to approve the tool that launched the session, every
 * time, and the fleet documentation tells agents to run them. Unconditional
 * because a Claude host without the wrapper cannot receive these settings at
 * all.
 *
 * Scoped to those two names: this approves the wrapper, not a shell.
 */
const WRAPPER_COMMAND_ALLOW = ['Bash(clx:*)', 'Bash(cxx:*)'];

/** A configured setting the renderer withheld because it would be inert for this render. */
export interface ClaudeSettingOmission {
  path: string;
  value: string;
  reason: string;
}

/**
 * The structured advisor wins over the native one; either is withheld (not
 * rewritten) when the effective session model would make Claude Code skip it.
 * Host renders apply host model overrides before this, so the check is per host.
 */
function claudeAdvisorOmissions(settings: NormalizedSettings, partial: Record<string, unknown>): ClaudeSettingOmission[] {
  if (settings.advisorModel) {
    const reason = claudeAdvisorProblem(settings.model, settings.advisorModel);
    return reason ? [{ path: 'advisorModel', value: settings.advisorModel, reason }] : [];
  }
  const native = partial['advisorModel'];
  const reason = typeof native === 'string' ? claudeAdvisorRankProblem(settings.model, native) : null;
  return reason ? [{ path: 'native_settings.advisorModel', value: native as string, reason }] : [];
}

export function renderClaudeSettingsPartial(
  settings: NormalizedSettings,
  opts: { agentMessagingEnabled?: boolean } = {},
): { partial: Record<string, unknown>; owned_paths: string[]; omitted?: ClaudeSettingOmission[] } {
  const partial = withClaudeModelEffort(settings);
  const owned = claudeNativeOwnedPaths(partial);
  if (settings.model) {
    partial['model'] = settings.model;
    owned.push('model');
  }
  // NOTE: Claude Code does NOT read mcpServers from settings.json — the wrapper
  // (clx >= 0.6.21) splits the mcpServers.* owned paths out of this partial and
  // merges them into the top level of ~/.claude.json, where user-scope MCP
  // servers actually live. They stay in the partial so the transport contract
  // is unchanged for older wrappers.
  const servers = buildClaudeMcpServers(settings);
  if (Object.keys(servers).length > 0) {
    partial['mcpServers'] = servers;
    for (const name of Object.keys(servers)) owned.push(`mcpServers.${name}`);
  }
  if (settings.env) {
    partial['env'] = { ...asRecord(partial['env']), ...settings.env };
    for (const k of Object.keys(settings.env)) owned.push(`env.${k}`);
  }
  if (settings.statusLine) {
    partial['statusLine'] = { ...asRecord(partial['statusLine']), ...settings.statusLine };
    owned.push('statusLine');
  }
  if (settings.hooks) {
    partial['hooks'] = { ...asRecord(partial['hooks']), ...settings.hooks };
    for (const event of Object.keys(settings.hooks)) owned.push(`hooks.${event}`);
  }
  const perms: Record<string, unknown> = { ...asRecord(partial['permissions']) };
  if (settings.permissions) {
    for (const bucket of ['allow', 'ask', 'deny'] as const) {
      const arr = settings.permissions[bucket];
      if (arr && arr.length > 0) {
        perms[bucket] = arr;
        owned.push(`permissions.${bucket}`);
      }
    }
  }
  // Curating memory must not be the option that interrupts the user.
  //
  // Reads were already frictionless while every write, append, and delete raised
  // a prompt, so the permission config pushed agents toward exactly the
  // read-only behaviour the corpus shows: 113 reads to 3 writes, and zero
  // deletes in 9354 sessions. Now that the managed AGENTS.md block tells agents
  // to correct stale records as part of the task they are already doing, leaving
  // that asymmetry in place would make the instruction and the incentive point
  // in opposite directions.
  //
  // Derived from the configured server names rather than hardcoded, because the
  // tool identifier Claude Code matches on is `mcp__<server>__<tool>` and the
  // server name comes from client config. The wrapper unions these with the
  // user's own rules and removes them again if this ownership ever drops, so
  // this stays reversible.
  const curationAllow = Object.keys(servers).flatMap((server) =>
    CURATION_TOOLS.map((tool) => `mcp__${server}__${tool}`),
  );
  // Not derived from `servers` like the curation rules above: on Claude the
  // messaging server is provided by clx's per-launch `cxx-receiver` plugin and
  // therefore never appears in the rendered `mcpServers`. The fleet switch is
  // the signal, and the identifier is the plugin-scoped one Claude Code builds
  // (every supported clx, 0.8.11 and newer, ships the plugin).
  const agentMessaging = opts.agentMessagingEnabled === true;
  const agentMessagingAllow = agentMessaging
    ? AGENT_MESSAGING_TOOLS.map((tool) => `mcp__${CLAUDE_AGENT_MESSAGING_SERVER}__${tool}`)
    : [];
  // Same signal as the permission allowlist above: if the bus is provisioned,
  // this session is addressable, and an addressable session needs a ringer.
  // Operator-configured hooks for the same events are preserved and the ring is
  // appended, mirroring how `permissions.allow` unions rather than replaces.
  if (agentMessaging) {
    const configured = asRecord(partial['hooks']);
    const merged: Record<string, unknown> = { ...configured };
    for (const [event, groups] of Object.entries(managedRingerHooks())) {
      const prior = Array.isArray(configured[event]) ? (configured[event] as unknown[]) : [];
      merged[event] = [...prior, ...groups];
      if (!owned.includes(`hooks.${event}`)) owned.push(`hooks.${event}`);
    }
    partial['hooks'] = merged;
  }
  if (curationAllow.length > 0 || agentMessagingAllow.length > 0 || WRAPPER_COMMAND_ALLOW.length > 0) {
    const existing = Array.isArray(perms['allow']) ? (perms['allow'] as string[]) : [];
    perms['allow'] = [
      ...new Set([...existing, ...curationAllow, ...agentMessagingAllow, ...WRAPPER_COMMAND_ALLOW]),
    ];
    if (!owned.includes('permissions.allow')) owned.push('permissions.allow');
  }
  // `permissions.defaultMode` is a plain leaf path: it rides the generic dotted
  // merge in the wrapper (NOT the allow/ask/deny union special-case), so it is
  // written verbatim and removed via the stale-path pass when ownership drops.
  // Claude Code ignores a top-level `permissionMode`; this is the honored form.
  perms['defaultMode'] = settings.permissionMode ?? perms['defaultMode'] ?? DEFAULT_CLAUDE_PERMISSION_MODE;
  owned.push('permissions.defaultMode');
  partial['permissions'] = perms;
  const omitted = claudeAdvisorOmissions(settings, partial);
  if (omitted.length > 0) {
    // Not owned either, so the wrapper removes a value it wrote earlier.
    delete partial['advisorModel'];
  } else if (settings.advisorModel) {
    partial['advisorModel'] = settings.advisorModel;
    owned.push('advisorModel');
  }
  return {
    partial,
    owned_paths: [...new Set(owned)].filter(
      (path) =>
        !owned.some((parent) => path.startsWith(`${parent}.`)) &&
        (path !== 'advisorModel' || 'advisorModel' in partial),
    ),
    ...(omitted.length > 0 && { omitted }),
  };
}

/** Host-aware partial render (applies per-host claude model + managed clx MCP). */
export function renderClaudeSettingsPartialForHost(opts: HostRenderOptions): {
  partial: Record<string, unknown>;
  owned_paths: string[];
  sha256: string;
  clamped: ClaudePermissionClamp | null;
  omitted?: ClaudeSettingOmission[];
} {
  assertNativeConfigSupport(opts.settings, opts.host, ENGINE_CLAUDE);
  const withHostModel = applyHostModelOverrides(asRecord(opts.settings), opts.host, ENGINE_CLAUDE);
  assertClaudeSettingsModelSupport(withHostModel, opts.host, opts.modelPolicy);
  const posture = applyPostureToSettings(
    withHostModel,
    opts.securityLevels,
    ENGINE_CLAUDE,
  );
  // Last, so it clamps whatever actually won -- posture, host override or template.
  const { settings: settingsWithOverrides, clamped } = clampClaudePermissionModeForUser(
    posture,
    opts.username,
  );
  const normalized = normalizeSettings(settingsWithOverrides, {
    applyCodexDefaults: false,
    engine: ENGINE_CLAUDE,
  });
  const withManaged = injectManagedMcp(normalized, {
    host: opts.host,
    baseUrl: opts.baseUrl,
    apiKey: opts.apiKey,
    engine: ENGINE_CLAUDE,
    managedMcpToken: opts.managedMcpToken,
    agentMessagingEnabled: opts.agentMessagingEnabled,
  });
  const { partial, owned_paths, omitted } = renderClaudeSettingsPartial(withManaged, {
    agentMessagingEnabled: opts.agentMessagingEnabled,
  });
  // Older wrappers interpret dots as hierarchy, so a literal map key must not
  // be served as an encoded path until the host can apply it correctly.
  if (
    opts.host &&
    owned_paths.some((path) => path.startsWith('json:')) &&
    versionCompare(opts.host.claudeWrapperVersion ?? '0', '0.9.66') < 0
  ) {
    throw new ValidationError(
      'Claude native settings with literal dots in map keys require cxx 0.9.66 or newer; update this host first',
      {
        param: 'native_settings',
      },
    );
  }
  // Component B of the response-verbosity dial: reinforce the CLAUDE.md policy
  // text with Claude Code's own output-style mechanism. Level 0 (or unset)
  // omits the key entirely so a host/user's manually chosen style is left
  // alone, same as every other allowlisted key when its source input is empty.
  const outputStyleName = opts.responseVerbosityLevel
    ? RESPONSE_VERBOSITY_OUTPUT_STYLE_NAMES[opts.responseVerbosityLevel]
    : undefined;
  if (outputStyleName) {
    partial['outputStyle'] = outputStyleName;
    owned_paths.push('outputStyle');
  }
  // Fleet default: Claude Code hands its own computed rate-limit reading
  // (Pro/Max 5-hour + 7-day quota) to whatever statusLine command is
  // configured, on every render. Capturing and reporting that is how this
  // fleet surfaces live Claude usage on the dashboard quota bar (push-first:
  // the server reads an account itself only after a window reset, with the
  // canonical access token and never a refresh -- claude-usage-read.ts).
  // An admin-configured statusLine (rendered above) always wins over this default.
  //
  // Host renders only: every supported cxx (0.7.24 and newer) ships
  // `cxx claude-quota-statusline`.
  if (!partial['statusLine'] && opts.host) {
    partial['statusLine'] = { type: 'command', command: 'cxx claude-quota-statusline' };
    owned_paths.push('statusLine');
  }
  const json = JSON.stringify(partial, null, 2) + '\n';
  return {
    partial,
    owned_paths,
    sha256: createHash('sha256').update(json).digest('hex'),
    clamped,
    ...(omitted && { omitted }),
  };
}

export function normalizeHomePath(
  home: string | null | undefined,
  username: string | null | undefined,
): string | null {
  const rawHome = normalizeName(home ?? null);
  if (rawHome) return rawHome;
  const user = normalizeName(username ?? null);
  if (!user) return null;
  const base = user.includes('\\') ? user.split('\\').pop() : user;
  return base ? `/home/${base}` : null;
}

export function injectTrustedProjectToml(content: string, homePath: string | null): string {
  if (!homePath) return content;
  const header = `[projects.${tomlString(homePath)}]`;
  if (content.includes(header)) return content;
  const stanza = `${header}\ntrust_level = "trusted"\n`;
  if (content.trim() === '') return stanza;
  return content.replace(/\s*$/, '\n\n') + stanza;
}

/** A Codex profile shipped as its own `<name>.config.toml`. */
export interface RenderedProfile {
  name: string;
  sha256: string;
  content: string;
}

export interface RenderResult {
  /** Grok TOML merge ownership; MCP names are literal suffixes. */
  owned_paths?: string[];
  /** Present (possibly empty) only for a host whose Codex takes profiles as files. */
  profiles?: RenderedProfile[];
  content: string;
  sha256: string;
  size_bytes: number;
  settings: NormalizedSettings;
}

export interface AdminFetchResult {
  status: 'missing' | 'ok';
  /** Canonical document id; unlike sha256, also changes for settings-only edits. */
  revision: string | null;
  sha256?: string;
  updated_at?: string | null;
  size_bytes?: number;
  content?: string;
  /** Raw authored settings when validation_error is present; never treat them as renderable. */
  settings?: NormalizedSettings | null;
  validation_error?: { code: 'validation_failed'; message: string; param?: string };
}

export interface StoreResult extends AdminFetchResult {
  status: 'ok';
  revision: string;
  sha256: string;
  updated_at: string | null;
  size_bytes: number;
  content: string;
  settings: NormalizedSettings;
  change: 'created' | 'updated' | 'unchanged';
}

export class ClientConfigService {
  constructor(
    private readonly db: Database,
    private readonly configWrite?: ConfigWriteContext,
  ) {}

  async adminFetch(engine: Engine = ENGINE_CODEX): Promise<AdminFetchResult> {
    const owner = ownerRuntimeFor(this.db);
    if (owner) {
      owner.assertOwner();
      const row = [...owner.state.snapshot().table('clientConfigDocuments').by('engine', engine)].sort(
        (a, b) => b.id - a.id,
      )[0];
      if (!row) return { status: 'missing', revision: null };
      const inspected = this.inspectAdminSettings(row.settings, engine);
      const rendered = inspected.rendered;
      // Legacy authored bodies may differ from today's renderer; load only the
      // exact immutable revision requested, never discover its head through SQL.
      let body = rendered?.content ?? '';
      if (!rendered || rendered.sha256 !== row.sha256) {
        const content = owner.state.snapshot().content('clientConfigDocuments', row.id, 'body');
        if (typeof content !== 'string') throw new Error('Owned configuration revision is missing content');
        body = content;
      }
      return {
        status: 'ok',
        revision: String(row.id),
        sha256: row.sha256,
        updated_at: row.updatedAt,
        size_bytes: Buffer.byteLength(body, 'utf8'),
        content: body,
        settings: inspected.settings,
        ...(inspected.validation_error && { validation_error: inspected.validation_error }),
      };
    }
    const rows = await this.db
      .select()
      .from(clientConfigDocuments)
      .where(eq(clientConfigDocuments.engine, engine))
      .orderBy(desc(clientConfigDocuments.id))
      .limit(1);
    const row = rows.find((r) => r.engine === engine) ?? rows[0];
    if (!row) return { status: 'missing', revision: null };
    const body = row.body;
    const sha = row.sha256 ?? createHash('sha256').update(body).digest('hex');
    const inspected = row.settings && typeof row.settings === 'object'
      ? this.inspectAdminSettings(row.settings, engine) : { settings: null };
    return {
      status: 'ok',
      revision: String(row.id),
      sha256: sha,
      updated_at: row.updatedAt,
      size_bytes: Buffer.byteLength(body, 'utf8'),
      content: body,
      settings: inspected.settings,
      ...(inspected.validation_error && { validation_error: inspected.validation_error }),
    };
  }

  private inspectAdminSettings(settings: unknown, engine: Engine): {
    settings: NormalizedSettings | null;
    rendered?: RenderResult;
    validation_error?: AdminFetchResult['validation_error'];
  } {
    try {
      // Preserve supported historical read migrations before applying current
      // rendering checks; authoring-only coercion rules still govern new writes.
      const normalized = engine === ENGINE_KIMI ? normalizeKimiSettings(settings, true) : engine === ENGINE_GROK ? normalizeGrokSettings(settings)
        : normalizeSettings(settings, { applyCodexDefaults: engine === ENGINE_CODEX, engine });
      const rendered = this.render(normalized, engine);
      return { settings: rendered.settings, rendered };
    } catch (error) {
      if (!(error instanceof ValidationError)) throw error;
      // A successful read is not proof the saved values remain valid. Keep the
      // authored JSON available for correction without normalizing away evidence.
      return {
        settings: settings && typeof settings === 'object' && !Array.isArray(settings)
          ? structuredClone(settings) as NormalizedSettings : null,
        validation_error: { code: 'validation_failed', message: error.message, ...(error.param && { param: error.param }) },
      };
    }
  }

  render(settingsInput: unknown, engine: Engine = ENGINE_CODEX): RenderResult {
    if (engine === ENGINE_CODEX) validateCodexFeatureAuthoring(settingsInput);
    if (engine === ENGINE_CLAUDE) {
      normalizeClaudeNativeSettings(asRecord(settingsInput).native_settings);
      validateClaudeAdvisorAuthoring(settingsInput);
      validateClaudeFastModeAuthoring(settingsInput);
    }
    const normalized =
      engine === ENGINE_KIMI ? normalizeKimiSettings(settingsInput) : engine === ENGINE_GROK
        ? normalizeGrokSettings(settingsInput)
        : normalizeSettings(settingsInput, { applyCodexDefaults: engine === ENGINE_CODEX, engine });
    const content =
      engine === ENGINE_KIMI ? renderKimiSettings(normalized) : engine === ENGINE_GROK
        ? renderGrokSettings(normalized)
        : engine === ENGINE_CLAUDE
          ? renderClaudeSettings(normalized)
          : renderToml(normalized);
    return {
      content,
      sha256: createHash('sha256').update(content).digest('hex'),
      size_bytes: Buffer.byteLength(content, 'utf8'),
      settings: normalized,
      ...(engine === ENGINE_KIMI && { owned_paths: kimiNativeOwnedPaths(kimiSettingsDocument(normalized)) }),
      ...(engine === ENGINE_CODEX && {
        profiles: sortEntriesByName(normalized.profiles).flatMap((profile) => {
          const name = normalizeName(profile.name);
          if (!name || !PROFILE_FILE_NAME.test(name)) return [];
          const body = renderProfileToml(profile);
          return [{ name, content: body, sha256: createHash('sha256').update(body).digest('hex') }];
        }),
      }),
    };
  }

  async store(
    payload: { settings?: unknown; sha256?: unknown; expected_revision?: unknown },
    sourceHostId: number | null = null,
    engine: Engine = ENGINE_CODEX,
    audit?: typeof logs.$inferInsert,
  ): Promise<StoreResult> {
    const owner = ownerRuntimeFor(this.db);
    if (owner) {
      const rendered = this.render(payload.settings, engine);
      if (!rendered.content) throw new ValidationError('config cannot be empty', { param: 'settings' });
      let result!: StoreResult;
      await mutateOwnerState(owner, {
        kind: 'config.store',
        payload: {
          engine,
          sourceHostId,
          audit: (audit as unknown as Json) ?? null,
          settings: rendered.settings as unknown as Json,
          expectedRevision: (payload.expected_revision as Json) ?? null,
          sha256: typeof payload.sha256 === 'string' ? payload.sha256 : null,
        },
        prepare(ctx) {
          const existing = [...ctx.draft.table('clientConfigDocuments').by('engine', engine)].sort(
            (a, b) => b.id - a.id,
          )[0];
          if (payload.expected_revision !== undefined) {
            const expected = payload.expected_revision;
            if (expected !== null && (typeof expected !== 'string' || !/^[1-9]\d*$/.test(expected)))
              throw new ValidationError(
                'expected_revision must be a saved revision string or null for a missing config',
                { param: 'expected_revision' },
              );
            const current = existing ? String(existing.id) : null;
            if (expected !== current)
              throw new ConflictError(
                'Configuration changed since it was loaded; reload and review your changes before saving',
                'config_revision_conflict',
                { expected_revision: expected, current_revision: current },
              );
          }
          if (payload.sha256 !== undefined && payload.sha256 !== null && payload.sha256 !== '') {
            if (
              typeof payload.sha256 !== 'string' ||
              !/^[a-f0-9]{64}$/.test(payload.sha256.trim().toLowerCase())
            )
              throw new ValidationError('sha256 must be 64 hex characters when provided', {
                param: 'sha256',
              });
            if (existing && existing.sha256.toLowerCase() !== payload.sha256.trim().toLowerCase())
              throw new ValidationError(
                'sha256 does not match current saved config.toml (reload before saving)',
                { param: 'sha256' },
              );
          }
          const unchanged =
            existing &&
            existing.sha256 === rendered.sha256 &&
            settingsHash(existing.settings ?? {}) === settingsHash(rendered.settings);
          const change = unchanged ? 'unchanged' : existing ? 'updated' : 'created';
          const at = unchanged ? existing.updatedAt : nowIso();
          result = {
            status: 'ok',
            revision: unchanged ? String(existing.id) : '',
            sha256: rendered.sha256,
            updated_at: at,
            size_bytes: rendered.size_bytes,
            content: rendered.content,
            settings: rendered.settings,
            change,
          };
          if (!unchanged) {
            const values = {
              sha256: rendered.sha256,
              body: rendered.content,
              settings: rendered.settings as unknown as Record<string, unknown>,
              sourceHostId,
              engine,
              createdAt: at,
              updatedAt: at,
            };
            ctx.write(async (tx) => {
              const [inserted] = await tx.insert(clientConfigDocuments).values(values);
              const id = Number(inserted.insertId);
              for (const prior of ctx.draft.table('clientConfigDocuments').by('engine', engine))
                ctx.draft.removeRow('clientConfigDocuments', prior);
              ctx.draft.upsert('clientConfigDocuments', { ...values, id });
              result.revision = String(id);
            });
          }
          if (audit) ctx.write(tx => persistAuditLog(tx, audit).then(() => undefined));
          return () => result as unknown as Json;
        },
      });
      if (result.change !== 'unchanged')
        wsPublisher.publish('settings.changed', { kind: 'client_config', change: result.change, engine });
      return result;
    }
    if (!this.configWrite) {
      return withClientConfigWriteLock(this.db, engine, (tx, _existing, context) =>
        new ClientConfigService(tx, context).store(payload, sourceHostId, engine, audit),
      );
    }
    const rendered = this.render(payload.settings, engine);

    const existingRows = await this.db
      .select()
      .from(clientConfigDocuments)
      .where(eq(clientConfigDocuments.engine, engine))
      .orderBy(desc(clientConfigDocuments.id))
      .limit(1);
    const existing = existingRows.find((r) => r.engine === engine) ?? existingRows[0];

    if (payload.expected_revision !== undefined) {
      const expected = payload.expected_revision;
      if (expected !== null && (typeof expected !== 'string' || !/^[1-9]\d*$/.test(expected))) {
        throw new ValidationError(
          'expected_revision must be a saved revision string or null for a missing config',
          {
            param: 'expected_revision',
          },
        );
      }
      const current = existing ? String(existing.id) : null;
      if (expected !== current) {
        throw new ConflictError(
          'Configuration changed since it was loaded; reload and review your changes before saving',
          'config_revision_conflict',
          { expected_revision: expected, current_revision: current },
        );
      }
    }

    if (payload.sha256 !== undefined && payload.sha256 !== null && payload.sha256 !== '') {
      if (typeof payload.sha256 !== 'string') {
        throw new ValidationError('sha256 must be a string', { param: 'sha256' });
      }
      const provided = payload.sha256.trim().toLowerCase();
      if (provided === '' || !/^[a-f0-9]{64}$/.test(provided)) {
        throw new ValidationError('sha256 must be 64 hex characters when provided', { param: 'sha256' });
      }
      if (existing && existing.sha256.toLowerCase() !== provided) {
        throw new ValidationError('sha256 does not match current saved config.toml (reload before saving)', {
          param: 'sha256',
        });
      }
    }

    if (rendered.content === '') {
      throw new ValidationError('config cannot be empty', { param: 'settings' });
    }

    let change: 'created' | 'updated' | 'unchanged' = 'created';
    if (existing) {
      const contentUnchanged = existing.sha256 === rendered.sha256;
      const settingsUnchanged = settingsHash(existing.settings ?? {}) === settingsHash(rendered.settings);
      change = contentUnchanged && settingsUnchanged ? 'unchanged' : 'updated';
    }

    let savedSha: string;
    let savedBody: string;
    let savedUpdatedAt: string;
    let savedRevision: string;

    if (change === 'unchanged' && existing) {
      savedSha = existing.sha256;
      savedBody = existing.body;
      savedUpdatedAt = existing.updatedAt;
      savedRevision = String(existing.id);
    } else {
      const nowTs = nowIso();
      const [inserted] = await this.db.insert(clientConfigDocuments).values({
        sha256: rendered.sha256,
        body: rendered.content,
        settings: rendered.settings as unknown as Record<string, unknown>,
        sourceHostId,
        engine,
        createdAt: nowTs,
        updatedAt: nowTs,
      });
      savedSha = rendered.sha256;
      savedBody = rendered.content;
      savedUpdatedAt = nowTs;
      savedRevision = String(inserted.insertId);
      this.configWrite.afterCommit(() =>
        wsPublisher.publish('settings.changed', { kind: 'client_config', change, engine }),
      );
    }

    if (audit) await persistAuditLog(this.db, audit);
    return {
      status: 'ok',
      revision: savedRevision,
      sha256: savedSha,
      updated_at: savedUpdatedAt,
      size_bytes: Buffer.byteLength(savedBody, 'utf8'),
      content: savedBody,
      settings: rendered.settings,
      change,
    };
  }
}
