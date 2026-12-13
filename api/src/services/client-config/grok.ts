import { ValidationError } from '../../http/errors.js';
import { normalizeSettings } from '../config-normalizer.js';
import type { NormalizedSettings } from '../config-normalizer.js';
import { grokNativeOwnedPaths, normalizeGrokNativeSettings, renderGrokNativeToml } from '../grok-native-settings.js';
import {
  GROK_DEFAULT_MODEL,
  GROK_DEFAULT_CONTEXT_WINDOW,
  GROK_MODEL_DEFAULT_REASONING_EFFORTS,
  GROK_SUPPORTED_MODELS,
  normalizeGrokContextWindow,
  normalizeGrokEffort,
  normalizeGrokModel,
} from '../grok-models.js';
import { asRecord, normalizeName, sortEntriesByName } from './records.js';
import type { EngineRenderer } from './renderer.js';
import type { Host } from '../../db/schema.js';
import { versionCompare } from '../wrapper-bin-registry.js';

// Grok Build (config.toml).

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
export function withGrokNativeMcp(settings: NormalizedSettings): NormalizedSettings {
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

export function grokSettingsDocument(input: NormalizedSettings, includeNativeMcp = true): Record<string, unknown> {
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

export const grokRenderer: EngineRenderer = {
  normalize: (raw) => normalizeGrokSettings(raw),
  prepareManaged: withGrokNativeMcp,
  // Admin renders show the native MCP tables; a host render has them folded into mcp_servers already.
  render: (settings, ctx) => (ctx.forHost ? renderGrokNativeToml(grokSettingsDocument(settings, false)) : renderGrokSettings(settings)),
  ownedPaths(settings, ctx) {
    if (!ctx.forHost) return undefined;
    const owned = grokNativeOwnedPaths(grokSettingsDocument(settings, false));
    assertGrokHostOwnsPaths(owned, ctx.host);
    return owned;
  },
};

function assertGrokHostOwnsPaths(owned: string[], host: Host | null): void {
  if (
    owned.some((path) => path.startsWith('json:')) &&
    host &&
    (!host.grokWrapperVersion || versionCompare(host.grokWrapperVersion, '0.9.66') < 0)
  ) {
    throw new ValidationError(
      'These Grok native settings require cxx 0.9.66 or newer for exact config ownership; update the wrapper first',
      { param: 'settings.native_settings' },
    );
  }
}
