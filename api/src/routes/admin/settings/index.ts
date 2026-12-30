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

import { previewInactivityWindow } from '../../../services/host-lifecycle.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { RouteContext } from '../../index.js';
import { readQuotaAdvice, parseQuotaAdvice, QUOTA_ADVICE_KEY } from '../../../services/quota-advice.js';
import { readQuotaLimits } from '../../../services/quota-limits.js';
import { AUTO_UPDATE_ENABLED_KEY, LAUNCH_PICKER_ENABLED_KEY, SettingsService } from '../../../services/settings.js';
import { CLAUDE_AUTO_COMPACT_KEY, loadClaudeAutoCompact, parseClaudeAutoCompact } from '../../../services/claude-auto-compact.js';
import { CLAUDE_SKIP_ACCOUNT_DIALOG_KEY, loadClaudeSkipAccountDialog } from '../../../services/claude-account-dialog.js';
import {
  CLAUDE_FEEDBACK_SURVEY_KEY,
  CLAUDE_OWN_MEMORY_KEY,
  loadClaudeFeedbackSurvey,
  loadClaudeOwnMemory,
} from '../../../services/claude-session-switches.js';
import {
  ClientVersionsService,
  coerceCodexVersionToMinimum,
  GROK_MIN_CLIENT_VERSION,
  KIMI_MIN_CLIENT_VERSION,
  isClientVersionStale,
  isSemanticVersion,
  isSupportedGrokVersion,
  isSupportedKimiVersion,
  normalizeVersion,
  type AvailableRelease,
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
import { bodyOf, checked, engineMessage, flagField, lenientBoolean, parseZod, plainBody } from '../parse.js';
import { nowIso } from '../../../util/timestamp.js';
import { ENGINE_CLAUDE, ENGINE_CODEX, ENGINE_GROK, ENGINE_KIMI, ENGINE_LABELS, ENGINES, isEngine, parseEngine, type Engine } from '../../../util/engine.js';
import {
  API_SURFACES,
  API_SURFACE_IDS,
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
import { GUIDANCE_CLAIMS_INLINE_KEY, GUIDANCE_MESSAGING_INLINE_KEY } from '../../../services/managed-agents-features.js';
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

/**
 * The settings that are one boolean flag: body/response field, `versions` key,
 * default, audit action. `read` replaces the plain flag read where the stored
 * value needs a service's own default (fleet auto-update).
 */
interface FlagSetting {
  field: string;
  key: string;
  fallback: boolean;
  audit: string;
  read?: (settings: SettingsService) => Promise<boolean>;
}
const FLAGS = {
  apiState: { field: 'disabled', key: 'api_disabled', fallback: false, audit: 'admin.api.state' },
  cdxSilent: { field: 'silent', key: 'cdx_silent', fallback: false, audit: 'admin.cdx_silent' },
  apiKeysInChat: { field: 'enabled', key: API_KEYS_IN_CHAT_ALLOWED_KEY, fallback: false, audit: 'admin.api_keys_in_chat' },
  // Guidance M3: `inline: true` keeps a family's rare cases in the served document instead of its Skill.
  guidanceMessagingInline: { field: 'inline', key: GUIDANCE_MESSAGING_INLINE_KEY, fallback: false, audit: 'admin.guidance_messaging_inline' },
  guidanceClaimsInline: { field: 'inline', key: GUIDANCE_CLAIMS_INLINE_KEY, fallback: false, audit: 'admin.guidance_claims_inline' },
  // Default on: the Model Class Check ships to every host until switched off.
  modelTierCheck: { field: 'enabled', key: MODEL_TIER_CHECK_ENABLED_KEY, fallback: true, audit: 'admin.model_tier_check' },
  subagentModelSelection: { field: 'enabled', key: SUBAGENT_MODEL_SELECTION_ENABLED_KEY, fallback: false, audit: 'admin.subagent_model_selection' },
  reverseDns: { field: 'enabled', key: 'reverse_dns_enabled', fallback: false, audit: 'admin.reverse_dns' },
  autoUpdate: { field: 'enabled', key: AUTO_UPDATE_ENABLED_KEY, fallback: false, audit: 'admin.auto_update', read: (settings) => settings.getFleetAutoUpdate() },
  insecureApproval: { field: 'enabled', key: 'insecure_approval_enabled', fallback: false, audit: 'admin.insecure_approval' },
  launchPicker: { field: 'enabled', key: LAUNCH_PICKER_ENABLED_KEY, fallback: false, audit: 'admin.launch_picker' },
} satisfies Record<string, FlagSetting>;

type VersionLock = { locked_version: string | null; locked_at: string | null };

/** What differs between the engines' fleet-wide client version locks. */
interface VersionLockPolicy {
  /** Answer for a missing or blank `selection`. */
  missing: string;
  /** Answer for a version the engine cannot run. */
  invalid: string;
  accepts: (normalized: string) => boolean;
  /** Pins below the supported floor are coerced upward (Codex), not rejected. */
  pin: (normalized: string) => string;
  setLock: (versions: ClientVersionsService, version: string | null) => Promise<VersionLock>;
}
const VERSION_LOCKS: Record<Engine, VersionLockPolicy> = {
  codex: {
    missing: 'selection must be one of: latest, or a version like 0.125.0',
    invalid: 'selection must be a semantic version like 0.125.0',
    accepts: isSemanticVersion,
    pin: coerceCodexVersionToMinimum,
    setLock: (versions, version) => versions.setCodexVersionLock(version),
  },
  claude: {
    missing: 'selection must be one of: latest, or a version like 2.1.170',
    invalid: 'selection must be a semantic version like 2.1.170',
    accepts: isSemanticVersion,
    pin: (normalized) => normalized,
    setLock: (versions, version) => versions.setClaudeVersionLock(version),
  },
  // Grok and Kimi targets stay isolated from Codex/Claude and start at their verified baselines.
  grok: {
    missing: `selection must be latest, or a version at least ${GROK_MIN_CLIENT_VERSION}`,
    invalid: `selection must be a supported semantic version at least ${GROK_MIN_CLIENT_VERSION}`,
    accepts: isSupportedGrokVersion,
    pin: (normalized) => normalized,
    setLock: (versions, version) => versions.setGrokVersionLock(version),
  },
  kimi: {
    missing: `selection must be latest, or a version at least ${KIMI_MIN_CLIENT_VERSION}`,
    invalid: `selection must be a supported semantic version at least ${KIMI_MIN_CLIENT_VERSION}`,
    accepts: isSupportedKimiVersion,
    pin: (normalized) => normalized,
    setLock: (versions, version) => versions.setKimiVersionLock(version),
  },
};

/** `POST /admin/quota-mode`: `limit_percent` and `week_partition` keep their stored value when absent or null. */
const QUOTA_MODE_BODY = bodyOf({
  hard_fail: flagField('hard_fail must be boolean'),
  limit_percent: z.unknown().transform((value, ctx): number | null => {
    if (value === undefined || value === null) return null;
    const n = Number(value);
    if (!Number.isFinite(n) || n < 50 || n > 100) {
      ctx.issues.push({ code: 'custom', message: 'limit_percent must be between 50 and 100', input: value });
      return z.NEVER;
    }
    return Math.trunc(n);
  }),
  week_partition: z.unknown().transform((value, ctx): string | null => {
    if (value === undefined || value === null) return null;
    const s = String(value).trim().toLowerCase();
    if (!['off', '5', '7'].includes(s)) {
      ctx.issues.push({ code: 'custom', message: 'week_partition must be one of: off, 5, 7', input: value });
      return z.NEVER;
    }
    return s;
  }),
  advice: z.unknown(),
});

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

function requireEngine(value: unknown): Engine {
  if (!isEngine(value)) {
    throw new ValidationError(engineMessage(), { param: 'engine' });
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

  // ── boolean flags ─────────────────────────────────────────────────────────
  // Each pair reads one flag from `versions` and writes it back from
  // `{ <field>: boolean }`, with an `admin.<setting>` audit row. The kill
  // switch `/admin/api/state` GET stays outside the kill switch itself, so
  // admins can flip it back; authentication still applies (see the header).
  const flagGet = (flag: FlagSetting) => async () =>
    ok({ [flag.field]: flag.read ? await flag.read(settings) : await settings.getFlag(flag.key, flag.fallback) });
  const flagPost = (flag: FlagSetting) => {
    const bodySchema = bodyOf({ [flag.field]: flagField(`${flag.field} must be boolean`) });
    return async (req: FastifyRequest) => {
      const value = parseZod(bodySchema, req.body)[flag.field] as boolean;
      await settings.setFlag(flag.key, value);
      await recordLog(ctx, flag.audit, { [flag.field]: value });
      return ok({ [flag.field]: value });
    };
  };
  app.get('/admin/api/state', { preHandler: app.requireAdmin }, flagGet(FLAGS.apiState));
  app.post('/admin/api/state', { preHandler: app.requireAdmin }, flagPost(FLAGS.apiState));
  app.get('/admin/cdx-silent', { preHandler: app.requireAdmin }, flagGet(FLAGS.cdxSilent));
  app.post('/admin/cdx-silent', { preHandler: app.requireAdmin }, flagPost(FLAGS.cdxSilent));
  app.get('/admin/api-keys-in-chat', { preHandler: app.requireAdmin }, flagGet(FLAGS.apiKeysInChat));
  app.post('/admin/api-keys-in-chat', { preHandler: app.requireAdmin }, flagPost(FLAGS.apiKeysInChat));
  app.get('/admin/guidance/messaging-inline', { preHandler: app.requireAdmin }, flagGet(FLAGS.guidanceMessagingInline));
  app.post('/admin/guidance/messaging-inline', { preHandler: app.requireAdmin }, flagPost(FLAGS.guidanceMessagingInline));
  app.get('/admin/guidance/claims-inline', { preHandler: app.requireAdmin }, flagGet(FLAGS.guidanceClaimsInline));
  app.post('/admin/guidance/claims-inline', { preHandler: app.requireAdmin }, flagPost(FLAGS.guidanceClaimsInline));
  app.get('/admin/model-tier-check', { preHandler: app.requireAdmin }, flagGet(FLAGS.modelTierCheck));
  app.post('/admin/model-tier-check', { preHandler: app.requireAdmin }, flagPost(FLAGS.modelTierCheck));
  app.get('/admin/subagent-model-selection', { preHandler: app.requireAdmin }, flagGet(FLAGS.subagentModelSelection));
  app.post('/admin/subagent-model-selection', { preHandler: app.requireAdmin }, flagPost(FLAGS.subagentModelSelection));
  app.get('/admin/reverse-dns', { preHandler: app.requireAdmin }, flagGet(FLAGS.reverseDns));
  app.post('/admin/reverse-dns', { preHandler: app.requireAdmin }, flagPost(FLAGS.reverseDns));
  app.get('/admin/auto-update', { preHandler: app.requireAdmin }, flagGet(FLAGS.autoUpdate));
  app.post('/admin/auto-update', { preHandler: app.requireAdmin }, flagPost(FLAGS.autoUpdate));
  app.get('/admin/launch-picker', { preHandler: app.requireAdmin }, flagGet(FLAGS.launchPicker));
  app.post('/admin/launch-picker', { preHandler: app.requireAdmin }, flagPost(FLAGS.launchPicker));
  app.get('/admin/insecure-approval', { preHandler: app.requireAdmin }, flagGet(FLAGS.insecureApproval));
  app.post('/admin/insecure-approval', { preHandler: app.requireAdmin }, flagPost(FLAGS.insecureApproval));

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
    const body = parseZod(bodyOf({ tiers: z.unknown() }), req.body);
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
    const { mode } = parseZod(
      bodyOf({
        mode: checked(`mode must be one of: ${AGENTS_GENERATION_MODES.join(', ')}`, parseAgentsGenerationMode),
      }),
      req.body,
    );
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
    const { level } = parseZod(
      bodyOf({ level: z.unknown().transform((value) => clampInt(value, 0, 4, 0)) }),
      req.body,
    );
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
    const { form } = parseZod(
      bodyOf({
        form: checked(`form must be one of: ${ADDRESS_FORMS.join(', ')}`, (value) =>
          typeof value === 'string' && (ADDRESS_FORMS as readonly string[]).includes(value.trim().toLowerCase())
            ? normalizeAddressForm(value)
            : null,
        ),
      }),
      req.body,
    );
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
    const { theme } = parseZod(
      bodyOf({ theme: checked(`theme must be one of: ${ADMIN_THEMES.join(', ')}`, normalizeTheme) }),
      req.body,
    );
    await settings.set('admin_theme', theme);
    await recordLog(ctx, 'admin.theme', { theme });
    return ok({ theme });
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
    const { enabled } = parseZod(
      bodyOf({ enabled: checked('enabled must be a boolean', (value) => (typeof value === 'boolean' ? value : null)) }),
      req.body,
    );
    await settings.set(CLAUDE_SKIP_ACCOUNT_DIALOG_KEY, enabled ? '1' : '0');
    await recordLog(ctx, 'admin.claude_account_dialog', { enabled });
    return ok({ enabled });
  });

  // ── claude-own-memory, claude-feedback-survey ─────────────────────────────
  // enabled: Claude keeps its own notes / asks for feedback; off reaches the hosts in settings.json.
  const storeClaudeSwitch = async (body: unknown, key: string, audit: string) => {
    const { enabled } = parseZod(
      bodyOf({ enabled: checked('enabled must be a boolean', (value) => (typeof value === 'boolean' ? value : null)) }),
      body,
    );
    await settings.set(key, enabled ? '1' : '0');
    await recordLog(ctx, audit, { enabled });
    return ok({ enabled });
  };
  app.get('/admin/claude-own-memory', { preHandler: app.requireAdmin }, async () =>
    ok({ enabled: await loadClaudeOwnMemory(settings) }));
  app.post('/admin/claude-own-memory', { preHandler: app.requireAdmin }, async (req) =>
    storeClaudeSwitch(req.body, CLAUDE_OWN_MEMORY_KEY, 'admin.claude_own_memory'));
  app.get('/admin/claude-feedback-survey', { preHandler: app.requireAdmin }, async () =>
    ok({ enabled: await loadClaudeFeedbackSurvey(settings) }));
  app.post('/admin/claude-feedback-survey', { preHandler: app.requireAdmin }, async (req) =>
    storeClaudeSwitch(req.body, CLAUDE_FEEDBACK_SURVEY_KEY, 'admin.claude_feedback_survey'));

  app.get<{ Params: { engine: string } }>('/admin/model-policy/:engine', { preHandler: app.requireAdmin }, async (req) =>
    ok(await readModelPolicy(ctx.db, requireEngine(req.params.engine))));
  app.put<{ Params: { engine: string }; Body: { latest_only?: unknown } }>('/admin/model-policy/:engine', { preHandler: app.requireAdmin }, async (req) => {
    const engine = requireEngine(req.params.engine);
    // Only `latest_only` is accepted; any other key is refused the same way.
    const { latest_only: latestOnly } = parseZod(
      bodyOf({ latest_only: checked('latest_only must be boolean', (v) => (typeof v === 'boolean' ? v : null)) }),
      req.body,
    );
    if (Object.keys(plainBody(req.body)).some((key) => key !== 'latest_only'))
      throw new ValidationError('latest_only must be boolean', { param: 'latest_only' });
    await settings.setFlag(modelPolicyKey(engine), latestOnly);
    await recordLog(ctx, 'admin.model_policy', { engine, latest_only: latestOnly });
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

  // ── client version locks (codex, claude, grok, kimi) ──────────────────────
  const versionLockPost = (engine: Engine) => {
    const policy = VERSION_LOCKS[engine];
    const bodySchema = bodyOf({
      selection: checked(policy.missing, (value) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null)),
    });
    return async (req: FastifyRequest) => {
      const { selection } = parseZod(bodySchema, req.body);
      let logSelection = 'latest';
      let lock: VersionLock;
      if (['latest', 'auto'].includes(selection.toLowerCase())) {
        await settings.set(`client_version_${engine}`, 'latest');
        lock = await policy.setLock(clientVersions, null);
        void clientVersions.availableClientVersion(true, engine);
      } else {
        const normalized = normalizeVersion(selection);
        if (!normalized || !policy.accepts(normalized)) {
          throw new ValidationError(policy.invalid, { param: 'selection' });
        }
        const pinned = policy.pin(normalized);
        lock = await policy.setLock(clientVersions, pinned);
        logSelection = pinned;
      }
      await recordLog(ctx, `admin.${engine}_version`, {
        selection: logSelection,
        locked_version: lock.locked_version,
      });
      return ok(lock);
    };
  };
  app.post('/admin/codex-version', { preHandler: app.requireAdmin }, versionLockPost(ENGINE_CODEX));

  // ── quota-mode ────────────────────────────────────────────────────────────
  app.get('/admin/quota-mode', { preHandler: app.requireAdmin }, async () => {
    const { hardFail, limitPercent } = await readQuotaLimits(ctx.db);
    const partitionRaw = (await settings.getString('quota_week_partition', 'off')) ?? 'off';
    const partition = ['off', '5', '7'].includes(partitionRaw) ? partitionRaw : 'off';
    return ok({ hard_fail: hardFail, limit_percent: limitPercent, week_partition: partition, advice: await readQuotaAdvice(settings) });
  });
  app.post('/admin/quota-mode', { preHandler: app.requireAdmin }, async (req) => {
    const body = parseZod(QUOTA_MODE_BODY, req.body);
    const hardFail = body.hard_fail;
    const limitPercent = body.limit_percent ?? (await readQuotaLimits(ctx.db)).limitPercent;
    const weekPartition = body.week_partition ?? ((await settings.getString('quota_week_partition', 'off')) ?? 'off');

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
  // What a different window would remove at once, before it is saved (D-5). Never prunes.
  app.post('/admin/prune-policy/preview', { preHandler: app.requireAdmin }, async (req) => {
    const { inactivity_days: days } = parseZod(
      bodyOf({
        inactivity_days: checked('inactivity_days must be an integer between 0 and 60', (value) => {
          const n = Number(value);
          return Number.isInteger(n) && n >= 0 && n <= 60 ? n : null;
        }),
      }),
      req.body,
    );
    return ok(await previewInactivityWindow(ctx.db, days, settings));
  });
  app.post('/admin/prune-policy', { preHandler: app.requireAdmin }, async (req) => {
    const { inactivity_days: days } = parseZod(
      bodyOf({
        inactivity_days: checked('inactivity_days must be an integer between 0 and 60', (value) => {
          const n = Number(value);
          return Number.isFinite(n) ? Math.max(0, Math.min(60, Math.trunc(n))) : null;
        }),
      }),
      req.body,
    );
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
    // `null` clears the override; anything else must be a level this server knows.
    const { min_api: minApi } = parseZod(
      bodyOf({
        min_api: z.unknown().transform((value, ctx): number | null => {
          if (value === null) return null;
          try {
            return validateMinApiInput(value);
          } catch (err) {
            ctx.issues.push({
              code: 'custom',
              message: `${(err as Error).message} (current API version ${COMMUNICATOR_API_VERSION}); send null to clear the override`,
              input: value,
            });
            return z.NEVER;
          }
        }),
      }),
      req.body,
    );
    const previous = communicatorApiLevels(await settings.getRaw(COMMUNICATOR_MIN_API_KEY)).min_api;
    if (minApi === null) {
      await settings.delete(COMMUNICATOR_MIN_API_KEY);
    } else {
      await settings.set(COMMUNICATOR_MIN_API_KEY, String(minApi));
    }
    const state = await communicatorApiState();
    await recordLog(ctx, 'admin.communicator_min_api', {
      min_api: state.min_api,
      previous,
      override_min_api: state.override_min_api,
    });
    return ok(state);
  });

  // ── versions ──────────────────────────────────────────────────────────────
  /** Every engine's stored version choice and the newest release known; `ask` goes to the release sources first. */
  const versionsReport = async (ask: boolean) => {
    const [availableCodex, availableClaude, availableGrok, availableKimi, summaryCodex, summaryClaude, summaryGrok, summaryKimi] = await Promise.all([
      clientVersions.availableClientVersion(ask, 'codex'),
      clientVersions.availableClientVersion(ask, 'claude'),
      clientVersions.availableClientVersion(ask, 'grok'),
      clientVersions.availableClientVersion(ask, 'kimi'),
      clientVersions.versionSummary('codex'),
      clientVersions.versionSummary('claude'),
      clientVersions.versionSummary('grok'),
      clientVersions.versionSummary('kimi'),
    ]);
    // `cached` says where this answer came from, `stale` that the source has not answered for hours.
    const release = (found: AvailableRelease | null) => found && { ...found, stale: isClientVersionStale(found.fetched_at) };
    return ok({
      available_client: release(availableCodex),
      versions: summaryCodex,
      claude_available_client: release(availableClaude),
      claude_versions: summaryClaude,
      grok_available_client: release(availableGrok),
      grok_versions: summaryGrok,
      kimi_available_client: release(availableKimi),
      kimi_versions: summaryKimi,
    });
  };
  // Two routes on purpose: the console reads again whenever a setting changes, and a check stores its
  // result as one. Reading through the check made every open Engines page check without end.
  app.get('/admin/versions', { preHandler: app.requireAdmin }, () => versionsReport(false));
  app.post('/admin/versions/check', { preHandler: app.requireAdmin }, () => versionsReport(true));

  app.post('/admin/claude/version', { preHandler: app.requireAdmin }, versionLockPost(ENGINE_CLAUDE));
  app.post('/admin/grok/version', { preHandler: app.requireAdmin }, versionLockPost(ENGINE_GROK));
  app.post('/admin/kimi/version', { preHandler: app.requireAdmin }, versionLockPost(ENGINE_KIMI));

  // ── api/surfaces — exposed API → backend engine routing ──────────────────
  // One row per exposed API. The backend column decides which engine answers;
  // the key namespace and kill switch stay with the surface (api-surfaces.ts).
  app.get('/admin/api/surfaces', { preHandler: app.requireAdmin }, async () => {
    return ok({
      surfaces: await listApiSurfaces(ctx.db),
      backends: ENGINES.map((engine) => ({ engine, label: ENGINE_LABELS[engine] })),
    });
  });
  app.post<{ Params: { surface?: string } }>('/admin/api/surfaces/:surface', { preHandler: app.requireAdmin }, async (req) => {
    const { surface } = req.params;
    if (!isApiSurfaceId(surface)) {
      const ids = API_SURFACE_IDS.map((id) => `"${id}"`);
      throw new ValidationError(`surface must be ${ids.slice(0, -1).join(', ')} or ${ids[ids.length - 1]}`, { param: 'surface' });
    }
    const { backend, disabled } = parseZod(
      bodyOf({
        // `parseEngine` refuses an unknown engine with its own answer.
        backend: z.unknown().transform((value) => (value === undefined ? null : parseEngine(value))),
        disabled: z.unknown().transform((value, ctx): boolean | null => {
          if (value === undefined) return null;
          const flag = lenientBoolean(value);
          if (flag === null) {
            ctx.issues.push({ code: 'custom', message: 'disabled must be boolean', input: value });
            return z.NEVER;
          }
          return flag;
        }),
      }).refine((value) => value.backend !== null || value.disabled !== null, {
        message: 'backend or disabled is required',
        path: ['backend'],
      }),
      req.body,
    );
    const def = API_SURFACES[surface];
    if (backend !== null) {
      const previous = storedBackend(await settings.getRaw(def.backendFlag), surface);
      // Routing an API onto an engine that is switched off fleet-wide would
      // just turn it into a 503. Leaving it where it already is stays allowed.
      if (backend !== previous) await assertFleetEngineEnabledForAdmin(ctx.db, backend);
      await settings.set(def.backendFlag, backend);
      await recordLog(ctx, 'admin.api.surface_backend', { surface, backend, previous });
    }
    if (disabled !== null) {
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
    const body = parseZod(
      bodyOf({
        // A blank or non-string model leaves the stored one alone.
        default_model: z.unknown().transform((value, ctx): string | null => {
          if (typeof value !== 'string' || value.trim() === '') return null;
          const model = value.trim().toLowerCase();
          if (!(CLAUDE_SUPPORTED_MODELS as readonly string[]).includes(model)) {
            ctx.issues.push({
              code: 'custom',
              message: `default_model must be one of: ${CLAUDE_SUPPORTED_MODELS.join(', ')}`,
              input: value,
            });
            return z.NEVER;
          }
          return model;
        }),
        max_tokens: z.unknown().transform((value, ctx): number | null => {
          if (value === undefined || value === null) return null;
          const n = Number(value);
          if (!Number.isFinite(n) || n < 256 || n > 200_000) {
            ctx.issues.push({ code: 'custom', message: 'max_tokens must be 256..200000', input: value });
            return z.NEVER;
          }
          return Math.trunc(n);
        }),
      }),
      req.body,
    );
    const writes: Record<string, unknown> = {};
    if (body.default_model !== null) {
      await settings.set('claude_default_model', body.default_model);
      writes.default_model = body.default_model;
    }
    if (body.max_tokens !== null) {
      await settings.setInt('claude_max_tokens', body.max_tokens);
      writes.max_tokens = body.max_tokens;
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
    const { mode } = parseZod(
      bodyOf({
        mode: checked(`mode must be one of ${AUTHORIZATION_MODES.join(', ')}`, (value) =>
          typeof value === 'string' && isAuthorizationMode(value) ? value : null,
        ),
      }),
      req.body,
    );
    const actor = req.admin!.user;
    await service.setMode(mode, { id: actor.id, username: actor.username });
    await recordLog(ctx, 'admin.authorization_mode', { mode });
    return ok(await service.state());
  });
}
