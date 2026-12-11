import { appendAuditLog } from '../../../services/audit-log.js';
/**
 * /admin/* settings endpoints. Each pair (GET + POST) reads and writes one
 * setting from the `versions` table via SettingsService. Every mutation
 * publishes a `settings.changed` WS event (via SettingsService) and writes an
 * `admin.<setting>` row to `logs`.
 *
 * The kill-switch `/admin/api/state GET` is intentionally NOT gated by the
 * kill-switch itself — it must remain reachable so admins can flip it back
 * even after enabling it. Authentication (requireAdmin) still applies.
 */

import type { FastifyInstance } from 'fastify';
import type { RouteContext } from '../../index.js';
import { readQuotaAdvice, parseQuotaAdvice, QUOTA_ADVICE_KEY } from '../../../services/quota-advice.js';
import { AUTO_UPDATE_ENABLED_KEY, SettingsService } from '../../../services/settings.js';
import { CLAUDE_AUTO_COMPACT_KEY, loadClaudeAutoCompact, parseClaudeAutoCompact } from '../../../services/claude-auto-compact.js';
import { CLAUDE_SKIP_ACCOUNT_DIALOG_KEY, loadClaudeSkipAccountDialog } from '../../../services/claude-account-dialog.js';
import {
  ClientVersionsService,
  coerceCodexVersionToMinimum,
  GROK_MIN_CLIENT_VERSION,
  KIMI_MIN_CLIENT_VERSION,
  isSemanticVersion,
  isSupportedGrokVersion,
  isSupportedKimiVersion,
  normalizeVersion,
} from '../../../services/client-versions.js';
import {
  COMMUNICATOR_API_VERSION,
  COMMUNICATOR_MIN_API,
  COMMUNICATOR_MIN_API_KEY,
  apiLevelTracker,
  communicatorApiLevels,
  parseStoredMinApi,
  tallyApiLevels,
  validateMinApiInput,
} from '../../../services/communicator-api-version.js';
import { connections as communicatorConnections } from '../../../services/topology/communicator-registry.js';
import { readModelPolicy, modelPolicyKey } from '../../../services/model-policy.js';
import { ModelDefaultsService } from '../../../services/model-defaults.js';
import { assertFleetEngineEnabledForAdmin } from '../../../services/engine-switch.js';
import { ValidationError } from '../../../http/errors.js';
import { ok } from '../../../http/reply.js';
import { logs } from '../../../db/schema.js';
import { nowIso } from '../../../util/timestamp.js';
import { ENGINE_LABELS, ENGINES, isEngine, parseEngine, type Engine } from '../../../util/engine.js';
import {
  API_SURFACES,
  isApiSurfaceId,
  listApiSurfaces,
  storedBackend,
  type ApiSurfaceId,
} from '../../../services/api-surfaces.js';
import {
  CLAUDE_DEFAULT_MODEL,
  CLAUDE_SUPPORTED_MODELS,
} from '../../../services/claude-models.js';
import { API_KEYS_IN_CHAT_ALLOWED_KEY } from '../../../services/api-keys-in-chat.js';
import {
  MODEL_TIER_CHECK_ENABLED_KEY,
  MODEL_TIER_OVERRIDES_KEY,
  MODEL_TIER_WORK,
  MODEL_TIERS,
  modelTierCatalog,
  serializeModelTierOverrides,
  SUBAGENT_MODEL_SELECTION_ENABLED_KEY,
  tierResolver,
  validateModelTierOverrides,
} from '../../../services/model-tiers.js';
import {
  AUTHORIZATION_MODES,
  isAuthorizationMode,
} from '../../../security/authorization-mode.js';
import {
  AGENTS_GENERATION_MODE_KEY,
  AGENTS_GENERATION_MODES,
  normalizeAgentsGenerationMode,
  parseAgentsGenerationMode,
} from '../../../services/agents-generation-mode.js';
import {
  RESPONSE_VERBOSITY_LEVEL_DEFINITIONS,
  RESPONSE_VERBOSITY_SETTINGS_KEY,
  normalizeResponseVerbosityLevel,
} from '../../../services/agent-response-style.js';
import { readHostOverrideCounts } from '../../../services/host-override-counts.js';
import {
  ADDRESS_FORMS,
  ADDRESS_FORM_DEFINITIONS,
  ADDRESS_FORM_SETTINGS_KEY,
  DEFAULT_ADDRESS_FORM,
  normalizeAddressForm,
} from '../../../services/agent-address-form.js';

/**
 * The only values `/admin/theme` accepts. The legacy palette values remain
 * accepted for persisted account compatibility; the neutral frontend maps them
 * to System, Light, or Dark before rendering. Keep the wire-format union and
 * migration contract aligned with `test/unit/contract/frontend-theme-catalog.test.ts`.
 */
const ADMIN_THEMES = ['auto', 'auto-pink', 'light', 'dark', 'bright-pink', 'dark-pink'] as const;
type AdminTheme = (typeof ADMIN_THEMES)[number];

function normalizeTheme(input: unknown): AdminTheme | null {
  if (typeof input !== 'string') return null;
  const lower = input.trim().toLowerCase();
  return (ADMIN_THEMES as readonly string[]).includes(lower) ? (lower as AdminTheme) : null;
}

/** Each surface's kill switch keeps the audit action its legacy route uses. */
const SURFACE_STATE_AUDIT: Record<ApiSurfaceId, string> = {
  openai: 'admin.openai_api.state',
  anthropic: 'admin.claude_api.state',
  grok: 'admin.grok_api.state',
  kimi: 'admin.kimi_api.state',
};

function normalizeBool(value: unknown): boolean | null {
  if (value === true || value === false) return value;
  if (typeof value === 'string') {
    const s = value.trim().toLowerCase();
    if (s === '1' || s === 'true' || s === 'yes' || s === 'on') return true;
    if (s === '0' || s === 'false' || s === 'no' || s === 'off') return false;
  }
  if (value === 1) return true;
  if (value === 0) return false;
  return null;
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

function requireEngine(value: unknown): Engine {
  if (!isEngine(value)) {
    throw new ValidationError('engine must be one of: codex, claude', { param: 'engine' });
  }
  return value;
}

async function recordLog(
  ctx: RouteContext,
  action: string,
  details: Record<string, unknown>,
): Promise<void> {
  try {
    await appendAuditLog(ctx.db,{
      hostId: null,
      action,
      details: JSON.stringify(details),
      createdAt: nowIso(),
    });
  } catch {
    /* logging is best-effort */
  }
}

export async function registerAdminSettingsRoutes(
  app: FastifyInstance,
  ctx: RouteContext,
): Promise<void> {
  const settings = new SettingsService(ctx.db);
  const clientVersions = new ClientVersionsService(settings, app.log);
  const modelDefaults = new ModelDefaultsService(ctx.db);

  // ── api/state — kill switch (GET allowed even when killed) ────────────────
  app.get('/admin/api/state', { preHandler: app.requireAdmin }, async () => {
    return ok({ disabled: await settings.getFlag('api_disabled', false) });
  });
  app.post('/admin/api/state', { preHandler: app.requireAdmin }, async (req) => {
    const body = (req.body ?? {}) as { disabled?: unknown };
    const disabled = normalizeBool(body.disabled);
    if (disabled === null) throw new ValidationError('disabled must be boolean', { param: 'disabled' });
    await settings.setFlag('api_disabled', disabled);
    await recordLog(ctx, 'admin.api.state', { disabled });
    return ok({ disabled });
  });

  // ── cdx-silent ────────────────────────────────────────────────────────────
  app.get('/admin/cdx-silent', { preHandler: app.requireAdmin }, async () => {
    return ok({ silent: await settings.getFlag('cdx_silent', false) });
  });
  app.post('/admin/cdx-silent', { preHandler: app.requireAdmin }, async (req) => {
    const body = (req.body ?? {}) as { silent?: unknown };
    const silent = normalizeBool(body.silent);
    if (silent === null) throw new ValidationError('silent must be boolean', { param: 'silent' });
    await settings.setFlag('cdx_silent', silent);
    await recordLog(ctx, 'admin.cdx_silent', { silent });
    return ok({ silent });
  });

  // ── api-keys-in-chat ─────────────────────────────────────────────────────
  app.get('/admin/api-keys-in-chat', { preHandler: app.requireAdmin }, async () => {
    return ok({ enabled: await settings.getFlag(API_KEYS_IN_CHAT_ALLOWED_KEY, false) });
  });
  app.post('/admin/api-keys-in-chat', { preHandler: app.requireAdmin }, async (req) => {
    const body = (req.body ?? {}) as { enabled?: unknown };
    const enabled = normalizeBool(body.enabled);
    if (enabled === null) throw new ValidationError('enabled must be boolean', { param: 'enabled' });
    await settings.setFlag(API_KEYS_IN_CHAT_ALLOWED_KEY, enabled);
    await recordLog(ctx, 'admin.api_keys_in_chat', { enabled });
    return ok({ enabled });
  });

  // ── model-tier-check ─────────────────────────────────────────────────────
  // Default on: the Model Class Check ships to every host until switched off.
  app.get('/admin/model-tier-check', { preHandler: app.requireAdmin }, async () => {
    return ok({ enabled: await settings.getFlag(MODEL_TIER_CHECK_ENABLED_KEY, true) });
  });
  app.post('/admin/model-tier-check', { preHandler: app.requireAdmin }, async (req) => {
    const body = (req.body ?? {}) as { enabled?: unknown };
    const enabled = normalizeBool(body.enabled);
    if (enabled === null) throw new ValidationError('enabled must be boolean', { param: 'enabled' });
    await settings.setFlag(MODEL_TIER_CHECK_ENABLED_KEY, enabled);
    await recordLog(ctx, 'admin.model_tier_check', { enabled });
    return ok({ enabled });
  });

  // ── model-tiers ──────────────────────────────────────────────────────────
  // The registry sets each model's default tier; the operator's placements are
  // stored as deviations and take effect on the next AGENTS.md retrieve, advisor
  // availability and signed wrapper config. The write replaces every placement.
  const modelTierView = async () => {
    const { value, updatedAt } = await settings.getWithMeta(MODEL_TIER_OVERRIDES_KEY);
    const resolver = tierResolver(value);
    return {
      levels: MODEL_TIERS.map((tier) => ({ tier, work: MODEL_TIER_WORK[tier] })),
      models: modelTierCatalog(resolver),
      updated_at: value ? updatedAt : null,
    };
  };
  app.get('/admin/model-tiers', { preHandler: app.requireAdmin }, async () => ok(await modelTierView()));
  app.post('/admin/model-tiers', { preHandler: app.requireAdmin }, async (req) => {
    const body = (req.body ?? {}) as { tiers?: unknown };
    const { overrides, errors } = validateModelTierOverrides(body.tiers);
    if (errors.length) throw new ValidationError(errors.join('; '), { param: 'tiers' });
    const before = modelTierCatalog(tierResolver(await settings.getRaw(MODEL_TIER_OVERRIDES_KEY)));
    const raw = serializeModelTierOverrides(overrides);
    if (raw === '{}') await settings.delete(MODEL_TIER_OVERRIDES_KEY);
    else await settings.set(MODEL_TIER_OVERRIDES_KEY, raw);
    const after = modelTierCatalog(tierResolver(raw));
    const changes = after.flatMap((entry, index) => (entry.tier === before[index]?.tier ? [] : [{ engine: entry.engine, model: entry.id, from: before[index]?.tier ?? null, to: entry.tier }]));
    if (changes.length) await recordLog(ctx, 'admin.model_tiers', { changes });
    return ok(await modelTierView());
  });

  app.get('/admin/subagent-model-selection', { preHandler: app.requireAdmin }, async () => {
    return ok({ enabled: await settings.getFlag(SUBAGENT_MODEL_SELECTION_ENABLED_KEY, false) });
  });
  app.post('/admin/subagent-model-selection', { preHandler: app.requireAdmin }, async (req) => {
    const body = (req.body ?? {}) as { enabled?: unknown };
    const enabled = normalizeBool(body.enabled);
    if (enabled === null) throw new ValidationError('enabled must be boolean', { param: 'enabled' });
    await settings.setFlag(SUBAGENT_MODEL_SELECTION_ENABLED_KEY, enabled);
    await recordLog(ctx, 'admin.subagent_model_selection', { enabled });
    return ok({ enabled });
  });

  // ── agents-generation-mode ───────────────────────────────────────────────
  // Fleet-wide master switch for the canonical middle of AGENTS.md/CLAUDE.md.
  // It takes effect on the next retrieve with no new document version, so the
  // read fails open (`normalizeAgentsGenerationMode`) while the write is strict:
  // a typo here would otherwise silently reset the fleet to `managed`.
  app.get('/admin/agents-generation-mode', { preHandler: app.requireAdmin }, async () => {
    return ok({
      mode: normalizeAgentsGenerationMode(await settings.getString(AGENTS_GENERATION_MODE_KEY)),
      modes: AGENTS_GENERATION_MODES,
    });
  });
  app.post('/admin/agents-generation-mode', { preHandler: app.requireAdmin }, async (req) => {
    const body = (req.body ?? {}) as { mode?: unknown };
    const mode = parseAgentsGenerationMode(body.mode);
    if (mode === null) {
      throw new ValidationError(`mode must be one of: ${AGENTS_GENERATION_MODES.join(', ')}`, { param: 'mode' });
    }
    await settings.set(AGENTS_GENERATION_MODE_KEY, mode);
    await recordLog(ctx, 'admin.agents_generation_mode', { mode });
    return ok({ mode, modes: AGENTS_GENERATION_MODES });
  });

  // ── response-verbosity ───────────────────────────────────────────────────
  // Fleet-wide response-length dial (0 = today's behavior / no-op, 4 = at most
  // 2 sentences). Read fails open to 0 like every other posture-adjacent
  // setting; write is strict via clampInt.
  app.get('/admin/response-verbosity', { preHandler: app.requireAdmin }, async () => {
    const level = normalizeResponseVerbosityLevel(await settings.getInt(RESPONSE_VERBOSITY_SETTINGS_KEY, 0));
    return ok({ level, levels: RESPONSE_VERBOSITY_LEVEL_DEFINITIONS.map((d) => ({ level: d.level, label: d.label })) });
  });
  app.post('/admin/response-verbosity', { preHandler: app.requireAdmin }, async (req) => {
    const body = (req.body ?? {}) as { level?: unknown };
    const level = clampInt(body.level, 0, 4, 0);
    await settings.setInt(RESPONSE_VERBOSITY_SETTINGS_KEY, level);
    await recordLog(ctx, 'admin.response_verbosity', { level });
    return ok({ level });
  });

  // ── address-form ─────────────────────────────────────────────────────────
  // Fleet-wide formal/informal address (default informal). Rendered into the
  // managed policy block of every engine's served instructions.
  app.get('/admin/address-form', { preHandler: app.requireAdmin }, async () => {
    const form = normalizeAddressForm(await settings.getString(ADDRESS_FORM_SETTINGS_KEY, DEFAULT_ADDRESS_FORM));
    return ok({ form, forms: ADDRESS_FORM_DEFINITIONS.map((d) => ({ form: d.form, label: d.label, description: d.description })) });
  });
  app.post('/admin/address-form', { preHandler: app.requireAdmin }, async (req) => {
    const body = (req.body ?? {}) as { form?: unknown };
    if (typeof body.form !== 'string' || !(ADDRESS_FORMS as readonly string[]).includes(body.form.trim().toLowerCase()))
      throw new ValidationError(`form must be one of: ${ADDRESS_FORMS.join(', ')}`, { param: 'form' });
    const form = normalizeAddressForm(body.form);
    await settings.set(ADDRESS_FORM_SETTINGS_KEY, form);
    await recordLog(ctx, 'admin.address_form', { form });
    return ok({ form });
  });

  // ── theme ─────────────────────────────────────────────────────────────────
  app.get('/admin/theme', { preHandler: app.requireAdmin }, async () => {
    const raw = await settings.getString('admin_theme', 'auto');
    return ok({ theme: normalizeTheme(raw) ?? 'auto' });
  });
  app.post('/admin/theme', { preHandler: app.requireAdmin }, async (req) => {
    const body = (req.body ?? {}) as { theme?: unknown };
    const theme = normalizeTheme(body.theme);
    if (!theme) {
      throw new ValidationError(`theme must be one of: ${ADMIN_THEMES.join(', ')}`, { param: 'theme' });
    }
    await settings.set('admin_theme', theme);
    await recordLog(ctx, 'admin.theme', { theme });
    return ok({ theme });
  });

  // ── reverse-dns ───────────────────────────────────────────────────────────
  app.get('/admin/reverse-dns', { preHandler: app.requireAdmin }, async () => {
    return ok({ enabled: await settings.getFlag('reverse_dns_enabled', false) });
  });
  app.post('/admin/reverse-dns', { preHandler: app.requireAdmin }, async (req) => {
    const body = (req.body ?? {}) as { enabled?: unknown };
    const enabled = normalizeBool(body.enabled);
    if (enabled === null) throw new ValidationError('enabled must be boolean', { param: 'enabled' });
    await settings.setFlag('reverse_dns_enabled', enabled);
    await recordLog(ctx, 'admin.reverse_dns', { enabled });
    return ok({ enabled });
  });

  // ── auto-update ───────────────────────────────────────────────────────────
  app.get('/admin/auto-update', { preHandler: app.requireAdmin }, async () => {
    return ok({ enabled: await settings.getFleetAutoUpdate() });
  });
  app.post('/admin/auto-update', { preHandler: app.requireAdmin }, async (req) => {
    const body = (req.body ?? {}) as { enabled?: unknown };
    const enabled = normalizeBool(body.enabled);
    if (enabled === null) throw new ValidationError('enabled must be boolean', { param: 'enabled' });
    await settings.setFlag(AUTO_UPDATE_ENABLED_KEY, enabled);
    await recordLog(ctx, 'admin.auto_update', { enabled });
    return ok({ enabled });
  });

  // ── claude-auto-compact ───────────────────────────────────────────────────
  app.get('/admin/claude-auto-compact', { preHandler: app.requireAdmin }, async () => {
    return ok(await loadClaudeAutoCompact(settings));
  });
  app.post('/admin/claude-auto-compact', { preHandler: app.requireAdmin }, async (req) => {
    const choice = parseClaudeAutoCompact(req.body);
    await settings.set(CLAUDE_AUTO_COMPACT_KEY, JSON.stringify(choice));
    await recordLog(ctx, 'admin.claude_auto_compact', { mode: choice.mode, models: Object.keys(choice.models).length });
    return ok(choice);
  });

  // ── claude-account-dialog ─────────────────────────────────────────────────
  app.get('/admin/claude-account-dialog', { preHandler: app.requireAdmin }, async () => {
    // enabled: clx turns Claude Code's account-move dialog off.
    return ok({ enabled: await loadClaudeSkipAccountDialog(settings) });
  });
  app.post('/admin/claude-account-dialog', { preHandler: app.requireAdmin }, async (req) => {
    const body = (req.body ?? {}) as { enabled?: unknown };
    if (typeof body.enabled !== 'boolean') throw new ValidationError('enabled must be a boolean', { param: 'enabled' });
    await settings.set(CLAUDE_SKIP_ACCOUNT_DIALOG_KEY, body.enabled ? '1' : '0');
    await recordLog(ctx, 'admin.claude_account_dialog', { enabled: body.enabled });
    return ok({ enabled: body.enabled });
  });

  // ── insecure-approval ─────────────────────────────────────────────────────
  app.get('/admin/insecure-approval', { preHandler: app.requireAdmin }, async () => {
    return ok({ enabled: await settings.getFlag('insecure_approval_enabled', false) });
  });
  app.post('/admin/insecure-approval', { preHandler: app.requireAdmin }, async (req) => {
    const body = (req.body ?? {}) as { enabled?: unknown };
    const enabled = normalizeBool(body.enabled);
    if (enabled === null) throw new ValidationError('enabled must be boolean', { param: 'enabled' });
    await settings.setFlag('insecure_approval_enabled', enabled);
    await recordLog(ctx, 'admin.insecure_approval', { enabled });
    return ok({ enabled });
  });

  app.get<{ Params: { engine: string } }>('/admin/model-policy/:engine', { preHandler: app.requireAdmin }, async (req) =>
    ok(await readModelPolicy(ctx.db, requireEngine(req.params.engine))));
  app.put<{ Params: { engine: string }; Body: { latest_only?: unknown } }>('/admin/model-policy/:engine', { preHandler: app.requireAdmin }, async (req) => {
    const engine = requireEngine(req.params.engine);
    if (!req.body || typeof req.body.latest_only !== 'boolean' || Object.keys(req.body).some(key => key !== 'latest_only')) {
      throw new ValidationError('latest_only must be boolean', { param: 'latest_only' });
    }
    await settings.setFlag(modelPolicyKey(engine), req.body.latest_only);
    await recordLog(ctx, 'admin.model_policy', { engine, latest_only: req.body.latest_only });
    return ok(await readModelPolicy(ctx.db, engine));
  });

  // ── model-defaults ────────────────────────────────────────────────────────
  app.get<{ Params: { engine: string } }>(
    '/admin/model-defaults/:engine',
    { preHandler: app.requireAdmin },
    async (req) => ok(await modelDefaults.get(requireEngine(req.params.engine))),
  );
  app.post<{ Params: { engine: string }; Body: unknown }>(
    '/admin/model-defaults/:engine',
    { preHandler: app.requireAdmin },
    async (req) => {
      const engine = requireEngine(req.params.engine);
      const result = await modelDefaults.set(engine, req.body);
      await recordLog(ctx, 'admin.model_defaults', {
        engine: result.engine,
        model: result.model,
        reasoning_effort: result.reasoning_effort,
        ...(result.context_window !== undefined && { context_window: result.context_window }),
      });
      return ok(result);
    },
  );

  // ── codex-version ─────────────────────────────────────────────────────────
  app.post('/admin/codex-version', { preHandler: app.requireAdmin }, async (req) => {
    const body = (req.body ?? {}) as { selection?: unknown };
    if (typeof body.selection !== 'string' || body.selection.trim() === '') {
      throw new ValidationError('selection must be one of: latest, or a version like 0.125.0', {
        param: 'selection',
      });
    }
    const selection = body.selection.trim();
    const lower = selection.toLowerCase();
    let logSelection: string = 'latest';
    let lock: { locked_version: string | null; locked_at: string | null };
    if (lower === 'latest' || lower === 'auto') {
      await settings.set('client_version_codex', 'latest');
      lock = await clientVersions.setCodexVersionLock(null);
      void clientVersions.availableClientVersion(true);
    } else {
      const normalized = normalizeVersion(selection);
      if (!normalized || !isSemanticVersion(normalized)) {
        throw new ValidationError('selection must be a semantic version like 0.125.0', {
          param: 'selection',
        });
      }
      // Pins below the supported floor are coerced upward, not rejected.
      const pinned = coerceCodexVersionToMinimum(normalized);
      lock = await clientVersions.setCodexVersionLock(pinned);
      logSelection = pinned;
    }
    await recordLog(ctx, 'admin.codex_version', {
      selection: logSelection,
      locked_version: lock.locked_version,
    });
    return ok(lock);
  });

  // ── quota-mode ────────────────────────────────────────────────────────────
  app.get('/admin/quota-mode', { preHandler: app.requireAdmin }, async () => {
    const hardFail = await settings.getFlag('quota_hard_fail', true);
    const limitRaw = await settings.getInt('quota_limit_percent', 95);
    const limitPercent = clampInt(limitRaw, 50, 100, 95);
    const partitionRaw = (await settings.getString('quota_week_partition', 'off')) ?? 'off';
    const partition = ['off', '5', '7'].includes(partitionRaw) ? partitionRaw : 'off';
    return ok({ hard_fail: hardFail, limit_percent: limitPercent, week_partition: partition, advice: await readQuotaAdvice(settings) });
  });
  app.post('/admin/quota-mode', { preHandler: app.requireAdmin }, async (req) => {
    const body = (req.body ?? {}) as {
      hard_fail?: unknown;
      limit_percent?: unknown;
      week_partition?: unknown;
      advice?: unknown;
    };
    const hardFail = normalizeBool(body.hard_fail);
    if (hardFail === null) throw new ValidationError('hard_fail must be boolean', { param: 'hard_fail' });

    let limitPercent: number;
    if (body.limit_percent === undefined || body.limit_percent === null) {
      limitPercent = clampInt(await settings.getInt('quota_limit_percent', 95), 50, 100, 95);
    } else {
      const n = Number(body.limit_percent);
      if (!Number.isFinite(n) || n < 50 || n > 100) {
        throw new ValidationError('limit_percent must be between 50 and 100', {
          param: 'limit_percent',
        });
      }
      limitPercent = Math.trunc(n);
    }

    let weekPartition: string;
    if (body.week_partition === undefined || body.week_partition === null) {
      weekPartition = (await settings.getString('quota_week_partition', 'off')) ?? 'off';
    } else {
      const s = String(body.week_partition).trim().toLowerCase();
      if (!['off', '5', '7'].includes(s)) {
        throw new ValidationError('week_partition must be one of: off, 5, 7', {
          param: 'week_partition',
        });
      }
      weekPartition = s;
    }

    const advice = body.advice === undefined ? await readQuotaAdvice(settings) : parseQuotaAdvice(body.advice);
    await settings.setFlag('quota_hard_fail', hardFail);
    await settings.setInt('quota_limit_percent', limitPercent);
    await settings.set('quota_week_partition', weekPartition);
    if (body.advice !== undefined) await settings.set(QUOTA_ADVICE_KEY, JSON.stringify(advice));
    await recordLog(ctx, 'admin.quota_mode', {
      advice,
      hard_fail: hardFail,
      limit_percent: limitPercent,
      week_partition: weekPartition,
    });
    return ok({ hard_fail: hardFail, limit_percent: limitPercent, week_partition: weekPartition, advice });
  });

  // ── prune-policy ──────────────────────────────────────────────────────────
  app.get('/admin/prune-policy', { preHandler: app.requireAdmin }, async () => {
    const days = Math.max(0, Math.min(60, await settings.getInt('inactivity_window_days', 30)));
    return ok({ inactivity_window_days: days });
  });
  // How many hosts override each fleet-wide setting (counts only, no host detail).
  app.get('/admin/settings/host-overrides', { preHandler: app.requireAdmin }, async () => {
    return ok(await readHostOverrideCounts(ctx.db));
  });
  app.post('/admin/prune-policy', { preHandler: app.requireAdmin }, async (req) => {
    const body = (req.body ?? {}) as { inactivity_days?: unknown };
    const n = Number(body.inactivity_days);
    if (!Number.isFinite(n)) {
      throw new ValidationError('inactivity_days must be an integer between 0 and 60', {
        param: 'inactivity_days',
      });
    }
    const days = Math.max(0, Math.min(60, Math.trunc(n)));
    await settings.setInt('inactivity_window_days', days);
    await recordLog(ctx, 'admin.prune_policy', { inactivity_window_days: days });
    return ok({ inactivity_window_days: days });
  });

  // ── communicator/api-version ──────────────────────────────────────────────
  // The wrapper <-> server protocol level and its operator-raisable minimum
  // (services/communicator-api-version.ts). The minimum only advertises; the
  // server never blocks a client below it. Counts are the clients that stated a
  // level recently (process-local; a restart refills them within one poll).
  async function communicatorApiState() {
    const stored = await settings.getWithMeta(COMMUNICATOR_MIN_API_KEY);
    const levels = communicatorApiLevels(stored.value);
    return {
      ...levels,
      default_min_api: COMMUNICATOR_MIN_API,
      override_min_api: parseStoredMinApi(stored.value),
      override_updated_at: stored.updatedAt,
      clients: {
        hosts: apiLevelTracker.counts(levels),
        communicators: tallyApiLevels(
          [...communicatorConnections.values()].map((c) => c.api_version),
          levels,
        ),
      },
    };
  }
  app.get('/admin/communicator/api-version', { preHandler: app.requireAdmin }, async () => {
    return ok(await communicatorApiState());
  });
  app.post('/admin/communicator/api-version', { preHandler: app.requireAdmin }, async (req) => {
    const body = (req.body ?? {}) as { min_api?: unknown };
    const previous = communicatorApiLevels(await settings.getRaw(COMMUNICATOR_MIN_API_KEY)).min_api;
    if (body.min_api === null) {
      await settings.delete(COMMUNICATOR_MIN_API_KEY);
    } else {
      let min: number;
      try {
        min = validateMinApiInput(body.min_api);
      } catch (err) {
        throw new ValidationError(
          `${(err as Error).message} (current API version ${COMMUNICATOR_API_VERSION}); send null to clear the override`,
          { param: 'min_api' },
        );
      }
      await settings.set(COMMUNICATOR_MIN_API_KEY, String(min));
    }
    const state = await communicatorApiState();
    await recordLog(ctx, 'admin.communicator_min_api', {
      min_api: state.min_api,
      previous,
      override_min_api: state.override_min_api,
    });
    return ok(state);
  });

  // ── versions/check ────────────────────────────────────────────────────────
  app.post('/admin/versions/check', { preHandler: app.requireAdmin }, async () => {
    const [availableCodex, availableClaude, availableGrok, availableKimi, summaryCodex, summaryClaude, summaryGrok, summaryKimi] = await Promise.all([
      clientVersions.availableClientVersion(true, 'codex'),
      clientVersions.availableClientVersion(true, 'claude'),
      clientVersions.availableClientVersion(true, 'grok'),
      clientVersions.availableClientVersion(true, 'kimi'),
      clientVersions.versionSummary('codex'),
      clientVersions.versionSummary('claude'),
      clientVersions.versionSummary('grok'),
      clientVersions.versionSummary('kimi'),
    ]);
    return ok({
      available_client: availableCodex,
      versions: summaryCodex,
      claude_available_client: availableClaude,
      claude_versions: summaryClaude,
      grok_available_client: availableGrok,
kimi_available_client: availableKimi,
      grok_versions: summaryGrok,
kimi_versions: summaryKimi,
    });
  });

  // ── claude/version ────────────────────────────────────────────────────────
  app.post('/admin/claude/version', { preHandler: app.requireAdmin }, async (req) => {
    const body = (req.body ?? {}) as { selection?: unknown };
    if (typeof body.selection !== 'string' || body.selection.trim() === '') {
      throw new ValidationError('selection must be one of: latest, or a version like 2.1.170', {
        param: 'selection',
      });
    }
    const selection = body.selection.trim();
    const lower = selection.toLowerCase();
    let logSelection: string = 'latest';
    let lock: { locked_version: string | null; locked_at: string | null };
    if (lower === 'latest' || lower === 'auto') {
      await settings.set('client_version_claude', 'latest');
      lock = await clientVersions.setClaudeVersionLock(null);
      void clientVersions.availableClientVersion(true, 'claude');
    } else {
      const normalized = normalizeVersion(selection);
      if (!normalized || !isSemanticVersion(normalized)) {
        throw new ValidationError('selection must be a semantic version like 2.1.170', {
          param: 'selection',
        });
      }
      lock = await clientVersions.setClaudeVersionLock(normalized);
      logSelection = normalized;
    }
    await recordLog(ctx, 'admin.claude_version', {
      selection: logSelection,
      locked_version: lock.locked_version,
    });
    return ok(lock);
  });

  // Grok targets remain isolated from Codex/Claude and start at the verified baseline.
  app.post('/admin/grok/version', { preHandler: app.requireAdmin }, async (req) => {
    const body = (req.body ?? {}) as { selection?: unknown };
    if (typeof body.selection !== 'string' || body.selection.trim() === '') {
      throw new ValidationError(`selection must be latest, or a version at least ${GROK_MIN_CLIENT_VERSION}`, { param: 'selection' });
    }
    const selection = body.selection.trim();
    let lock: { locked_version: string | null; locked_at: string | null };
    let logSelection: string;
    if (['latest', 'auto'].includes(selection.toLowerCase())) {
      await settings.set('client_version_grok', 'latest');
      lock = await clientVersions.setGrokVersionLock(null);
      void clientVersions.availableClientVersion(true, 'grok');
      logSelection = 'latest';
    } else {
      const normalized = normalizeVersion(selection);
      if (!normalized || !isSupportedGrokVersion(normalized)) {
        throw new ValidationError(`selection must be a supported semantic version at least ${GROK_MIN_CLIENT_VERSION}`, { param: 'selection' });
      }
      lock = await clientVersions.setGrokVersionLock(normalized);
      logSelection = normalized;
    }
    await recordLog(ctx, 'admin.grok_version', { selection: logSelection, locked_version: lock.locked_version });
    return ok(lock);
  });
  app.post('/admin/kimi/version', { preHandler: app.requireAdmin }, async (req) => {
    const body = (req.body ?? {}) as { selection?: unknown };
    if (typeof body.selection !== 'string' || body.selection.trim() === '') {
      throw new ValidationError(`selection must be latest, or a version at least ${KIMI_MIN_CLIENT_VERSION}`, { param: 'selection' });
    }
    const selection = body.selection.trim();
    let lock: { locked_version: string | null; locked_at: string | null };
    let logSelection: string;
    if (['latest', 'auto'].includes(selection.toLowerCase())) {
      await settings.set('client_version_kimi', 'latest');
      lock = await clientVersions.setKimiVersionLock(null);
      void clientVersions.availableClientVersion(true, 'kimi');
      logSelection = 'latest';
    } else {
      const normalized = normalizeVersion(selection);
      if (!normalized || !isSupportedKimiVersion(normalized)) {
        throw new ValidationError(`selection must be a supported semantic version at least ${KIMI_MIN_CLIENT_VERSION}`, { param: 'selection' });
      }
      lock = await clientVersions.setKimiVersionLock(normalized);
      logSelection = normalized;
    }
    await recordLog(ctx, 'admin.kimi_version', { selection: logSelection, locked_version: lock.locked_version });
    return ok(lock);
  });

  // ── api/surfaces — exposed API → backend engine routing ──────────────────
  // One row per exposed API. The backend column decides which engine answers;
  // the key namespace and kill switch stay with the surface (api-surfaces.ts).
  app.get('/admin/api/surfaces', { preHandler: app.requireAdmin }, async () => {
    return ok({
      surfaces: await listApiSurfaces(ctx.db),
      backends: ENGINES.map((engine) => ({ engine, label: ENGINE_LABELS[engine] })),
    });
  });
  app.post('/admin/api/surfaces/:surface', { preHandler: app.requireAdmin }, async (req) => {
    const { surface } = req.params as { surface?: string };
    if (!isApiSurfaceId(surface)) {
      throw new ValidationError('surface must be "openai", "anthropic", "grok" or "kimi"', { param: 'surface' });
    }
    const body = (req.body ?? {}) as { backend?: unknown; disabled?: unknown };
    const backend = body.backend === undefined ? undefined : parseEngine(body.backend);
    const disabled = body.disabled === undefined ? undefined : normalizeBool(body.disabled);
    if (disabled === null) throw new ValidationError('disabled must be boolean', { param: 'disabled' });
    if (backend === undefined && disabled === undefined) {
      throw new ValidationError('backend or disabled is required', { param: 'backend' });
    }
    const def = API_SURFACES[surface];
    if (backend !== undefined) {
      const previous = storedBackend(await settings.getRaw(def.backendFlag), surface);
      // Routing an API onto an engine that is switched off fleet-wide would
      // just turn it into a 503. Leaving it where it already is stays allowed.
      if (backend !== previous) await assertFleetEngineEnabledForAdmin(ctx.db, backend);
      await settings.set(def.backendFlag, backend);
      await recordLog(ctx, 'admin.api.surface_backend', { surface, backend, previous });
    }
    if (disabled !== undefined) {
      await settings.setFlag(def.disabledFlag, disabled);
      await recordLog(ctx, SURFACE_STATE_AUDIT[surface], { disabled });
    }
    const row = (await listApiSurfaces(ctx.db)).find((r) => r.surface === surface);
    return ok(row);
  });

  // ── claude/settings ───────────────────────────────────────────────────────
  app.get('/admin/claude/settings', { preHandler: app.requireAdmin }, async () => {
    const [model, maxTokens, disabled] = await Promise.all([
      settings.getString('claude_default_model', CLAUDE_DEFAULT_MODEL),
      settings.getInt('claude_max_tokens', 8192),
      settings.getFlag('claude_api_disabled', false),
    ]);
    return ok({ default_model: model, max_tokens: maxTokens, disabled });
  });
  app.post('/admin/claude/settings', { preHandler: app.requireAdmin }, async (req) => {
    const body = (req.body ?? {}) as { default_model?: unknown; max_tokens?: unknown };
    const writes: Record<string, unknown> = {};
    if (typeof body.default_model === 'string' && body.default_model.trim() !== '') {
      const model = body.default_model.trim().toLowerCase();
      if (!(CLAUDE_SUPPORTED_MODELS as readonly string[]).includes(model)) {
        throw new ValidationError(`default_model must be one of: ${CLAUDE_SUPPORTED_MODELS.join(', ')}`, {
          param: 'default_model',
        });
      }
      await settings.set('claude_default_model', model);
      writes.default_model = model;
    }
    if (body.max_tokens !== undefined && body.max_tokens !== null) {
      const n = Number(body.max_tokens);
      if (!Number.isFinite(n) || n < 256 || n > 200_000) {
        throw new ValidationError('max_tokens must be 256..200000', { param: 'max_tokens' });
      }
      await settings.setInt('claude_max_tokens', Math.trunc(n));
      writes.max_tokens = Math.trunc(n);
    }
    await recordLog(ctx, 'admin.claude_settings', writes);

    const [model, maxTokens, disabled] = await Promise.all([
      settings.getString('claude_default_model', CLAUDE_DEFAULT_MODEL),
      settings.getInt('claude_max_tokens', 8192),
      settings.getFlag('claude_api_disabled', false),
    ]);
    return ok({ default_model: model, max_tokens: maxTokens, disabled });
  });

  // ---------------------------------------------------------------------
  // GET/POST /admin/authorization
  //
  // The fleet's authorization posture, and the record of what switching it
  // on would refuse. Unlike every other setting here this one is not a
  // preference — it decides how all the others are enforced — so it carries
  // its own capability, and that capability is enforced under both modes.
  // Otherwise a `compatible` installation would let every account flip its
  // own posture, in either direction.
  // ---------------------------------------------------------------------
  app.get('/admin/authorization', { preHandler: app.requireAdmin }, async () => {
    const service = app.authorizationMode;
    if (!service) throw new ValidationError('Authorization mode is unavailable');
    return ok(await service.state());
  });

  app.post('/admin/authorization', { preHandler: app.requireAdmin }, async (req) => {
    const service = app.authorizationMode;
    if (!service) throw new ValidationError('Authorization mode is unavailable');
    const body = (req.body ?? {}) as Record<string, unknown>;
    const raw = typeof body.mode === 'string' ? body.mode : '';
    if (!isAuthorizationMode(raw)) {
      throw new ValidationError(`mode must be one of ${AUTHORIZATION_MODES.join(', ')}`, {
        param: 'mode',
      });
    }
    const actor = req.admin!.user;
    await service.setMode(raw, { id: actor.id, username: actor.username });
    await recordLog(ctx, 'admin.authorization_mode', { mode: raw });
    return ok(await service.state());
  });
}
