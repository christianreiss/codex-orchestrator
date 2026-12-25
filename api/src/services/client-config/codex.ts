import {
  codexMcpServers,
  mergeNativeSettings,
  nativeRecord,
  validateCodexConfigDocument,
  validateCodexFeatureDocument,
} from '../codex-native-settings.js';
import { normalizeSettings, validateCodexFeatureAuthoring, type NormalizedSettings } from '../config-normalizer.js';
import { ENGINE_CODEX } from '../../util/engine.js';
import { versionCompare } from '../wrapper-bin-registry.js';
import { asRecord, normalizeName, sortEntriesByName } from './records.js';
import { sha256Hex } from '../../security/hash.js';
import { applyHostModelOverrides } from './host-overrides.js';
import { injectManagedMcp } from './managed-mcp.js';
import { applyPostureToSettings } from './posture.js';
import type { EngineRenderer } from './renderer.js';
import type { HostRenderOptions, RenderedProfile } from './types.js';
import { addKeyValue, isPresentRecord, renderNativeToml, tomlBareKey, tomlString } from './toml.js';

// Codex (config.toml): the scalar key tables, profile sidecar files, per-version
// removed paths and the managed-skill / trusted-project stanzas.

export const SCALAR_KEYS: Array<keyof NormalizedSettings> = [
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
export const DROPPED_SCALAR_RENDER_KEYS = new Set<keyof NormalizedSettings>([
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
export const RENAMED_SCALAR_RENDER_KEYS: Partial<Record<keyof NormalizedSettings, string>> = {
  local_provider: 'oss_provider',
};

/**
 * First codex-cli that refuses `--profile <name>` while `config.toml` carries
 * `[profiles.*]` and instead layers `$CODEX_HOME/<name>.config.toml` (confirmed
 * live on 0.156.1, 0.157.0 and 0.158.0, 2026-09-29: tables + `--profile` fail
 * with "failed to load configuration"; the sidecar file loads).
 */
/** A name the wrapper may safely turn into `$CODEX_HOME/<name>.config.toml`. */
export const PROFILE_FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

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
 * - `features.skill_search` (stable, default on): stage Removed in 0.174.0.
 * - `features.command_sessions_world_state`: stage Removed in 0.174 and 0.175
 *   only; stable and default on from 0.176.0, so an opt-out renders again.
 * - `realtime.voice`: 0.174.0 reads it into an ignored `legacy_voice` field.
 * - `features.guardianv2.async_elastic_sections`: ignored with a startup warning
 *   from 0.178.0; asynchronous scoring uses `sync_elastic_sections`.
 * - `features.defer_environment_context`: stage Removed in 0.179.0.
 * - `features.analytics_plan_history`: stage Removed in 0.180.0 (always on).
 * - `features.incremental_tools_legacy_gcp`: deleted from the 0.180.0 registry
 *   and schema; `--strict-config` refuses it there.
 *
 * A value is the first release without the path, or `[first, back]` when a later
 * release honours it again.
 */
export const CODEX_REMOVED_PATH_VERSIONS: Readonly<Record<string, string | readonly [from: string, until: string]>> = {
  'features.code_mode_host_grpc': '0.172.0',
  'features.hosted_search_policy': '0.173.0',
  'tools.client_search_provider': '0.173.0',
  'features.skill_search': '0.174.0',
  'features.command_sessions_world_state': ['0.174.0', '0.176.0'],
  'realtime.voice': '0.174.0',
  'features.guardianv2.async_elastic_sections': '0.178.0',
  'features.defer_environment_context': '0.179.0',
  'features.analytics_plan_history': '0.180.0',
  'features.incremental_tools_legacy_gcp': '0.180.0',
};

/**
 * Omit removed paths from root/native and profile/native settings for a host
 * whose observed Codex has removed them. An unreported version is not proven
 * to be new, so nothing is omitted. Never mutates its input; a table emptied
 * by the omission is dropped. Paths are dotted table keys; map identifiers
 * elsewhere (MCP server names, provider ids) are never interpreted.
 */
export function omitCodexRemovedPaths(settings: unknown, clientVersion: string | null | undefined): unknown {
  const observed = typeof clientVersion === 'string' ? clientVersion.match(/\b\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?\b/)?.[0] : undefined;
  if (!observed || !settings || typeof settings !== 'object' || Array.isArray(settings)) return settings;
  const removed = Object.entries(CODEX_REMOVED_PATH_VERSIONS)
    .filter(([, range]) => {
      const [from, until] = typeof range === 'string' ? [range] : range;
      return versionCompare(observed, from) >= 0 && (until === undefined || versionCompare(observed, until) < 0);
    })
    .map(([path]) => path.split('.'));
  if (removed.length === 0) return settings;
  const without = (scope: Record<string, unknown>, [key = '', ...rest]: string[]): Record<string, unknown> => {
    if (!Object.hasOwn(scope, key)) return scope;
    const out = { ...scope }, current = scope[key];
    if (rest.length === 0) delete out[key];
    else {
      if (!current || typeof current !== 'object' || Array.isArray(current)) return scope;
      const kept = without(current as Record<string, unknown>, rest);
      if (kept === current) return scope;
      if (Object.keys(kept).length === 0) delete out[key];
      else out[key] = kept;
    }
    return out;
  };
  const withoutRemoved = (scope: Record<string, unknown>) => removed.reduce(without, scope);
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

/** Compose native settings with explicit structured controls taking precedence. */
export function codexRenderDocument(settings: Record<string, unknown>): Record<string, unknown> {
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

/**
 * Fleet Skills are authoritative whenever the managed orchestrator MCP is
 * usable. Suppress Codex's built-in local creator in that exact case so its
 * higher-priority implicit trigger cannot bypass MCP discovery. Name matching
 * is supported by every Codex version admitted by the fleet floor and avoids
 * assuming the host's effective CODEX_HOME path.
 */
export function injectManagedCodexNativeSkillPolicy(settings: NormalizedSettings): NormalizedSettings {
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

/** Codex profiles as their own `<name>.config.toml` files, for hosts whose Codex layers them. */
export function renderCodexProfileFiles(
  withManaged: NormalizedSettings,
  normalized: NormalizedSettings,
  opts: HostRenderOptions,
  ctx: { codexUpgrades: Readonly<Record<string, string>> | undefined; managedMcpInjected: boolean },
): RenderedProfile[] {
  return sortEntriesByName(withManaged.profiles).flatMap((profile) => {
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
        normalizeSettings(profileInput, { applyCodexDefaults: false, engine: ENGINE_CODEX, codexUpgrades: ctx.codexUpgrades }),
        { ...opts, engine: ENGINE_CODEX },
      );
      if (ctx.managedMcpInjected) profileSettings = injectManagedCodexNativeSkillPolicy(profileSettings);
      body = injectTrustedProjectToml(
        renderToml(profileSettings),
        normalizeHomePath(opts.home, opts.username),
      );
    } else {
      body = renderProfileToml(profile);
    }
    return [{ name, sha256: sha256Hex(body), content: body }];
  });
}

/** The managed-skill stanza and the trusted home project, appended to a host's config.toml. */
export function finishCodexHostContent(
  content: string,
  withManaged: NormalizedSettings,
  opts: HostRenderOptions,
  managedMcpInjected: boolean,
): string {
  let out = content;
  if (managedMcpInjected && !withManaged.native_settings) out = injectManagedCodexSkillPolicyToml(out);
  return injectTrustedProjectToml(out, normalizeHomePath(opts.home, opts.username));
}

export const codexRenderer: EngineRenderer = {
  validateAuthoring: validateCodexFeatureAuthoring,
  normalize: (raw, opts) => normalizeSettings(raw, { applyCodexDefaults: true, engine: ENGINE_CODEX, codexUpgrades: opts?.codexUpgrades }),
  render: (settings, ctx) => renderToml(settings, ctx.forHost ? { profileTables: ctx.profileTables } : {}),
};
