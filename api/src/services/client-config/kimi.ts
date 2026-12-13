import { ValidationError } from '../../http/errors.js';
import type { NormalizedSettings } from '../config-normalizer.js';
import { normalizeSettings } from '../config-normalizer.js';
import {
  KIMI_DEFAULT_MODEL,
  KIMI_MODEL_CONTEXT_WINDOWS,
  KIMI_MODEL_DEFAULT_REASONING_EFFORTS,
  KIMI_SUPPORTED_MODELS,
  KIMI_MODEL_CAPABILITIES,
  KIMI_MODEL_REASONING_EFFORTS,
  kimiRetiredContextWindow,
  normalizeKimiContextWindow,
  normalizeKimiEffort,
  normalizeKimiModel,
} from '../kimi-models.js';
import { kimiNativeOwnedPaths, removedKimiSearchKeys, migrateStoredKimiNativeSettings, normalizeKimiNativeSettings, renderKimiNativeToml } from '../kimi-native-settings.js';
import { asRecord } from './records.js';
import type { EngineRenderer } from './renderer.js';

// Kimi Code (config.toml).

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
  // Normalization already refuses or drops the removed search keys; never publish them.
  const database = { ...asRecord(document.database) };
  for (const key of removedKimiSearchKeys) delete database[key];
  if (Object.keys(database).length) document.database = database;
  else delete document.database;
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

export const kimiRenderer: EngineRenderer = {
  // Kimi's read projection carries the managed MCP servers its owned paths are derived from.
  echoesManagedSettings: true,
  normalize: (raw, opts) => normalizeKimiSettings(raw, opts?.stored === true),
  render: (settings) => renderKimiSettings(settings),
  ownedPaths: (settings) => kimiNativeOwnedPaths(kimiSettingsDocument(settings)),
};
