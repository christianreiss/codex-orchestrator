/**
 * /admin/hosts/* + /admin/insecure-{approvals,domain-allows}/* routes.
 *
 * Every route attaches `app.requireAdmin` as the preHandler. Mutation routes
 * write an `admin_events` row (audit-first) and then publish the matching WS
 * event via the in-process publisher. The service layer (`host-management`
 * and `insecure-window-admin`) owns the actual DB work.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { RouteContext } from '../../index.js';
import { ValidationError } from '../../../http/errors.js';
import { parseZod } from '../parse.js';
import { makeAdminEventsWriter } from '../../../services/admin-events-writer.js';
import {
  HostManagementService,
  MIN_INSECURE_WINDOW_MINUTES,
  MAX_INSECURE_WINDOW_MINUTES,
} from '../../../services/host-management.js';
import { HostDaemonService } from '../../../services/host-daemon/service.js';
import { InsecureWindowAdminService } from '../../../services/insecure-window-admin.js';
import {
  DEFAULT_FLEET_WINDOW_MINUTES,
  MIN_FLEET_WINDOW_MINUTES,
  MAX_FLEET_WINDOW_MINUTES,
} from '../../../services/insecure-fleet-window.js';
import { parseReverseDnsModeInput, tinyintToModeString } from '../../../services/reverse-dns.js';
import { hostEnginesList } from '../../../services/host-engine-policy.js';
import { summarizeHostAgentsExtra } from '../../../services/host-agents-extra.js';
import { parseSecretScope } from '../../../services/secret-scope.js';
import { actionableRequestCount } from '../../../services/access-request-rule.js';
import type { Host } from '../../../db/schema.js';
import { ENGINE_CODEX, ENGINE_CLAUDE, ENGINE_GROK, ENGINE_KIMI, type Engine } from '../../../util/engine.js';

// ────────────────────────────────────────────────────────────────────────────
// Zod schemas
// ────────────────────────────────────────────────────────────────────────────

const booleanish = z.union([z.boolean(), z.number(), z.string()]).transform((v) => {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0;
  const s = v.toLowerCase().trim();
  if (['1', 'true', 'yes', 'on', 't', 'y'].includes(s)) return true;
  if (['0', 'false', 'no', 'off', 'f', 'n'].includes(s)) return false;
  throw new Error(`not a boolean: ${v}`);
});

const optionalBooleanishOrNull = z.union([z.boolean(), z.number(), z.string(), z.null()]).transform((v) => {
  if (v === null) return null;
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0;
  const s = v.toLowerCase().trim();
  if (['1', 'true', 'yes', 'on', 't', 'y'].includes(s)) return true;
  if (['0', 'false', 'no', 'off', 'f', 'n'].includes(s)) return false;
  throw new Error(`not a boolean or null: ${v}`);
});

const durationMinutesSchema = z
  .union([z.string(), z.number()])
  .transform((v) => {
    const n = typeof v === 'number' ? v : Number.parseInt(String(v).trim(), 10);
    if (!Number.isFinite(n)) {
      throw new Error('duration_minutes must be an integer');
    }
    return n;
  })
  .refine((n) => n >= MIN_INSECURE_WINDOW_MINUTES && n <= MAX_INSECURE_WINDOW_MINUTES, {
    message: `duration_minutes must be between ${MIN_INSECURE_WINDOW_MINUTES} and ${MAX_INSECURE_WINDOW_MINUTES}`,
  })
  .optional()
  .nullable();

const fleetDurationMinutesSchema = z
  .union([z.string(), z.number()])
  .transform((v) => {
    const n = typeof v === 'number' ? v : Number.parseInt(String(v).trim(), 10);
    if (!Number.isFinite(n)) {
      throw new Error('duration_minutes must be an integer');
    }
    return n;
  })
  .refine((n) => n >= MIN_FLEET_WINDOW_MINUTES && n <= MAX_FLEET_WINDOW_MINUTES, {
    message: `duration_minutes must be between ${MIN_FLEET_WINDOW_MINUTES} and ${MAX_FLEET_WINDOW_MINUTES}`,
  })
  .optional()
  .nullable();

const fleetWindowOpenSchema = z.object({ duration_minutes: fleetDurationMinutesSchema });

const enginesSchema = z
  .union([z.string(), z.array(z.string())])
  .transform((raw): Engine[] => {
    const parts: string[] = Array.isArray(raw) ? raw : raw.split(',');
    const out: Engine[] = [];
    for (const p of parts) {
      const t = String(p).trim().toLowerCase();
      if (t === ENGINE_CODEX || t === ENGINE_CLAUDE || t === ENGINE_GROK || t === ENGINE_KIMI) {
        if (!out.includes(t as Engine)) out.push(t as Engine);
      }
    }
    return out;
  })
  .optional();

const registerSchema = z.object({
  fqdn: z.string().min(1, 'fqdn is required'),
  // The console's "Add host" sends true: a known name is refused (409
  // host_fqdn_conflict) instead of silently getting a new key (D-3).
  create_only: z.boolean().optional(),
  daemon_enabled: z.boolean().optional(),
  secure: booleanish.optional(),
  vip: booleanish.optional(),
  temporary: booleanish.optional(),
  curl_insecure: booleanish.optional(),
  reverse_dns_mode: z.union([z.string(), z.null()]).optional(),
  duration_minutes: durationMinutesSchema,
  engines: enginesSchema,
});

const quickRegisterSchema = z.object({
  engines: enginesSchema,
  duration_minutes: durationMinutesSchema,
});

const allowSchema = z.object({ allow: booleanish });
const secureSchema = z.object({
  secure: booleanish,
  grace_minutes: z.union([z.number(), z.string()]).optional().nullable(),
});
const vipSchema = z.object({ vip: booleanish });
const temporarySchema = z.object({ temporary: booleanish });
const browserAccessSchema = z.object({ browser_access: booleanish });
const autoUpdateSchema = z.object({ override: optionalBooleanishOrNull.optional() });
const launchPickerSchema = z.object({ override: optionalBooleanishOrNull });
const insecureEnableSchema = z.object({ duration_minutes: durationMinutesSchema });
const reverseDnsSchema = z.object({ mode: z.string() });

const modelOverridesSchema = z
  .object({
    model_override: z.union([z.string(), z.null()]).optional(),
    reasoning_effort_override: z.union([z.string(), z.null()]).optional(),
    claude_model_override: z.union([z.string(), z.null()]).optional(),
    grok_model_override: z.union([z.string(), z.null()]).optional(),
    kimi_model_override: z.union([z.string(), z.null()]).optional(),
    grok_reasoning_effort_override: z.union([z.string(), z.null()]).optional(),
    kimi_reasoning_effort_override: z.union([z.string(), z.null()]).optional(),
    // Clear only: no admin route sets Claude's effort, but a stored legacy value must be removable.
    claude_reasoning_effort_override: z.null().optional(),
  })
  .strict();

const versionSelectionSchema = z.object({
  selection: z.union([z.string(), z.null()]).optional(),
  client_version_override: z.union([z.string(), z.null()]).optional(),
  claude_client_version_override: z.union([z.string(), z.null()]).optional(),
  grok_client_version_override: z.union([z.string(), z.null()]).optional(),
  kimi_client_version_override: z.union([z.string(), z.null()]).optional(),
  agents_document_id_override: z.union([z.string(), z.number(), z.null()]).optional(),
});

// `content: null` (or blank) clears the instructions. Size and content rules
// live in `normalizeHostAgentsExtra` so the service enforces them for every caller.
const agentsExtraSchema = z.object({ content: z.union([z.string(), z.null()]) }).strict();

// `scope: null` lifts the restriction; `[]` allows no secrets. Entry rules live
// in `normalizeSecretScope` so the service enforces them for every caller.
const secretScopeSchema = z.object({ scope: z.union([z.array(z.string()), z.null()]) }).strict();

function secretScopeToWire(host: Pick<Host, 'id' | 'fqdn' | 'secretScope'>): Record<string, unknown> {
  const scope = parseSecretScope(host.secretScope);
  return { host_id: host.id, fqdn: host.fqdn, restricted: scope !== null, scope };
}

const allowDomainSchema = z.object({
  domain: z.union([z.string(), z.null()]).optional(),
  duration_minutes: durationMinutesSchema,
  // `enabled_until = NULL` — an allow that never lapses. A flag rather than a
  // zero duration because 0 minutes is a legal (closed) window length, and
  // `window_minutes` still governs how long a matched host stays open.
  permanent: booleanish.optional(),
});

const approveSchema = z.object({
  duration_minutes: durationMinutesSchema,
});

const mintInstallerSchema = z.object({
  engines: enginesSchema,
  curl_insecure: booleanish.optional(),
});

const setEnginesSchema = z.object({
  engines: enginesSchema,
});

// ────────────────────────────────────────────────────────────────────────────
// Helpers
// ────────────────────────────────────────────────────────────────────────────

function parseId(raw: unknown, name = 'id'): number {
  const s = String(raw ?? '');
  if (!/^\d+$/.test(s)) throw new ValidationError(`${name} must be numeric`, { param: name });
  return Number.parseInt(s, 10);
}

function hostToWire(h: Omit<Host, 'apiKey' | 'apiKeyEnc'>): Record<string, unknown> {
  return {
    id: h.id,
    fqdn: h.fqdn,
    status: h.status,
    secure: h.secure === 1,
    vip: h.vip === 1,
    allow_roaming_ips: h.allowRoamingIps === 1,
    curl_insecure: h.curlInsecure === 1,
    browser_access: h.browserAccess !== 0,
    wrapper_canary: h.wrapperCanary === 1,
    auto_update_override:
      h.autoUpdateOverride === null || h.autoUpdateOverride === undefined ? null : h.autoUpdateOverride === 1,
    launch_picker_override:
      h.launchPickerOverride === null || h.launchPickerOverride === undefined ? null : h.launchPickerOverride === 1,
    reverse_dns_mode: tinyintToModeString(h.reverseDnsMode ?? null),
    model_override: h.modelOverride,
    reasoning_effort_override: h.reasoningEffortOverride,
    claude_model_override: h.claudeModelOverride,
    client_version_override: h.clientVersionOverride,
    claude_client_version_override: h.claudeClientVersionOverride,
    agents_document_id_override: h.agentsDocumentIdOverride,
    insecure_enabled_until:
      h.insecureEnabledUntil instanceof Date ? h.insecureEnabledUntil.toISOString() : h.insecureEnabledUntil,
    insecure_grace_until:
      h.insecureGraceUntil instanceof Date ? h.insecureGraceUntil.toISOString() : h.insecureGraceUntil,
    insecure_window_minutes: h.insecureWindowMinutes,
    grok_client_version: h.grokClientVersion,
    kimi_client_version: h.kimiClientVersion,
    grok_client_version_override: h.grokClientVersionOverride,
    kimi_client_version_override: h.kimiClientVersionOverride,
    grok_wrapper_version: h.grokWrapperVersion,
    kimi_wrapper_version: h.kimiWrapperVersion,
    grok_canonical_digest: h.grokAuthDigest,
    grok_model_override: h.grokModelOverride,
    kimi_model_override: h.kimiModelOverride,
    grok_reasoning_effort_override: h.grokReasoningEffortOverride,
    kimi_reasoning_effort_override: h.kimiReasoningEffortOverride,
    grok_last_refresh: h.grokLastRefresh,
    kimi_last_refresh: h.kimiLastRefresh,
    engines: h.engines,
    engines_list: hostEnginesList(h.engines),
    expires_at: h.expiresAt,
    last_refresh: h.lastRefresh,
    claude_last_refresh: h.claudeLastRefresh,
    updated_at: h.updatedAt,
  };
}

// ────────────────────────────────────────────────────────────────────────────
// Registration
// ────────────────────────────────────────────────────────────────────────────

export interface AdminHostRoutesOverrides {
  daemonService?: Pick<HostDaemonService, 'configureEnabled'>;
  hostService?: HostManagementService;
  insecure?: InsecureWindowAdminService;
}

export async function registerAdminHostsRoutes(
  app: FastifyInstance,
  ctx: RouteContext,
  overrides: AdminHostRoutesOverrides = {},
): Promise<void> {
  const events = makeAdminEventsWriter(ctx.db);
  const daemonService = overrides.daemonService ?? new HostDaemonService(ctx);
  const hostService =
    overrides.hostService ??
    new HostManagementService({
      db: ctx.db,
      env: ctx.env,
      keyring: ctx.keyring,
      events,
    });
  const insecure = overrides.insecure ?? new InsecureWindowAdminService({ db: ctx.db, env: ctx.env, events });

  // ─── #1 POST /admin/hosts/register ───
  app.route({
    method: 'POST',
    url: '/admin/hosts/register',
    config:{ownerResponse:'committed-action'},
    preHandler: app.requireAdmin,
    handler: async (req) => {
      const body = parseZod(registerSchema, req.body);
      let mode: 'global' | 'enabled' | 'disabled' | null = null;
      if (body.reverse_dns_mode !== undefined && body.reverse_dns_mode !== null) {
        const m = parseReverseDnsModeInput(body.reverse_dns_mode);
        if (m === null) {
          throw new ValidationError('reverse_dns_mode must be one of: global, enabled, disabled', {
            param: 'reverse_dns_mode',
          });
        }
        mode = m;
      }
      // Leave secure/engines undefined when the caller omits them so
      // HostManagementService.register() can preserve an existing host's
      // current values instead of resetting to the global defaults (only
      // applies to brand-new hosts).
      const { host, apiKeyPlain, installer } = await hostService.register({
        fqdn: body.fqdn,
        secure: body.secure,
        vip: body.vip,
        temporary: body.temporary,
        curl_insecure: body.curl_insecure,
        reverse_dns_mode: mode,
        duration_minutes: body.duration_minutes ?? null,
        engines: body.engines,
      }, { createOnly: body.create_only === true });
      if (body.daemon_enabled !== undefined) {
        const daemon = await daemonService.configureEnabled(host.id, body.daemon_enabled);
        await events.append('host.daemon.configured', {
          host_id: host.id,
          settings: {
            enabled: daemon.enabled,
            username: daemon.username,
            default_cwd: daemon.default_cwd,
            max_parallel: daemon.max_parallel,
            idle_minutes: daemon.idle_minutes,
            question_minutes: daemon.question_minutes,
          },
          admin_user_id: req.admin!.user.id,
        }, host.id);
      }
      return {
        host: { ...hostToWire(host), api_key: apiKeyPlain },
        installer,
      };
    },
  });

  // ─── POST /admin/hosts/:id/rotate-key ───
  // "Renew key…" on the host page (D-3): a new key and install command for an
  // existing host, nothing else changed. Body `{ fqdn }` must name the host.
  app.route({
    method: 'POST',
    url: '/admin/hosts/:id/rotate-key',
    config:{ownerResponse:'committed-action'},
    preHandler: app.requireAdmin,
    handler: async (req) => {
      const id = parseId((req.params as { id: string }).id);
      const body = parseZod(z.object({ fqdn: z.string() }), req.body);
      const { host, apiKeyPlain, installer } = await hostService.rotateKey(id, body.fqdn);
      return {
        host: { ...hostToWire(host), api_key: apiKeyPlain },
        installer,
      };
    },
  });

  // ─── #2 POST /admin/hosts/quick-register ───
  app.route({
    method: 'POST',
    url: '/admin/hosts/quick-register',
    preHandler: [app.requireAdmin],
    handler: async (req) => {
      const body = parseZod(quickRegisterSchema, req.body);
      // Omitted engines are left to the service, which applies the configured
      // default minus any engine switched off fleet-wide.
      const engines = body.engines && body.engines.length ? body.engines : undefined;
      const { host, apiKeyPlain, installer } = await hostService.quickRegister({
        engines,
        duration_minutes: body.duration_minutes ?? null,
      });
      return {
        host: { ...hostToWire(host), api_key: apiKeyPlain },
        installer,
      };
    },
  });

  // ─── #4 POST /admin/hosts/:id/installer ───
  app.route({
    method: 'POST',
    url: '/admin/hosts/:id/installer',
    preHandler: [app.requireAdmin],
    handler: async (req) => {
      const id = parseId((req.params as { id: string }).id);
      const body = parseZod(mintInstallerSchema, req.body ?? {});
      const requestedEngines = body.engines && body.engines.length ? body.engines : undefined;
      const { host, installer } = await hostService.mintInstaller(id, requestedEngines, {
        curlInsecure: body.curl_insecure,
      });
      return {
        host: hostToWire(host),
        installer,
      };
    },
  });

  // ─── POST /admin/hosts/:id/rescue-identity ───
  // "Media identity…" on the page of a rescue media host: what the medium
  // carries. The host API key it derives from is never part of the answer.
  app.route({
    method: 'POST',
    url: '/admin/hosts/:id/rescue-identity',
    preHandler: app.requireAdmin,
    handler: async (req, reply) => {
      reply.header('Cache-Control', 'no-store');
      return hostService.issueRescueIdentity(parseId((req.params as { id: string }).id));
    },
  });

  // ─── #5 DELETE /admin/hosts/:id ───
  app.route({
    method: 'DELETE',
    url: '/admin/hosts/:id',
    preHandler: app.requireAdmin,
    handler: async (req) => {
      const id = parseId((req.params as { id: string }).id);
      await hostService.delete(id);
      return { deleted: id };
    },
  });

  // ─── #5b POST /admin/hosts/:id/engines ───
  app.route({
    method: 'POST',
    url: '/admin/hosts/:id/engines',
    preHandler: app.requireAdmin,
    handler: async (req) => {
      const id = parseId((req.params as { id: string }).id);
      const body = parseZod(setEnginesSchema, req.body ?? {});
      if (!body.engines || body.engines.length === 0) {
        throw new ValidationError('engines must contain at least one of: codex, claude, grok, kimi', {
          param: 'engines',
        });
      }
      const host = await hostService.setEngines(id, body.engines);
      return { host: hostToWire(host) };
    },
  });

  // ─── #6b POST /admin/hosts/:id/release-ip-binding ───
  app.route({
    method: 'POST',
    url: '/admin/hosts/:id/release-ip-binding',
    preHandler: [app.requireAdmin],
    handler: async (req) => {
      const id = parseId((req.params as { id: string }).id);
      const host = await hostService.releaseIpBinding(id);
      return { host: hostToWire(host) };
    },
  });

  // ─── #7 POST /admin/hosts/:id/roaming ───
  app.route({
    method: 'POST',
    url: '/admin/hosts/:id/roaming',
    preHandler: [app.requireAdmin],
    handler: async (req) => {
      const id = parseId((req.params as { id: string }).id);
      const body = parseZod(allowSchema, req.body);
      const host = await hostService.setRoaming(id, body.allow);
      return { host: hostToWire(host) };
    },
  });

  // ─── #8 POST /admin/hosts/:id/secure ───
  app.route({
    method: 'POST',
    url: '/admin/hosts/:id/secure',
    preHandler: app.requireAdmin,
    handler: async (req) => {
      const id = parseId((req.params as { id: string }).id);
      const body = parseZod(secureSchema, req.body);
      let graceMinutes: number | null = null;
      if (body.grace_minutes !== undefined && body.grace_minutes !== null) {
        const n =
          typeof body.grace_minutes === 'number'
            ? body.grace_minutes
            : Number.parseInt(String(body.grace_minutes), 10);
        if (!Number.isFinite(n) || n < 0) {
          throw new ValidationError('grace_minutes must be a non-negative integer', {
            param: 'grace_minutes',
          });
        }
        graceMinutes = n;
      }
      const host = await hostService.setSecure(id, body.secure, graceMinutes);
      return { host: hostToWire(host) };
    },
  });

  // ─── #9 POST /admin/hosts/:id/vip ───
  app.route({
    method: 'POST',
    url: '/admin/hosts/:id/vip',
    preHandler: [app.requireAdmin],
    handler: async (req) => {
      const id = parseId((req.params as { id: string }).id);
      const body = parseZod(vipSchema, req.body);
      // VIP also makes the host a System Spawn source: while the fleet switch
      // is on, its agents may register new hosts. Granting that is a host
      // security transition; withdrawing it stays with `hosts.manage`.
      if (body.vip) await app.assertCapability(req, 'hosts.security_transition');
      const host = await hostService.setVip(id, body.vip);
      return { host: hostToWire(host) };
    },
  });

  // ─── #9b POST /admin/hosts/:id/temporary ───
  // Keep a temporary host. Only `false` is accepted: a host becomes temporary
  // at registration, never afterwards.
  app.route({
    method: 'POST',
    url: '/admin/hosts/:id/temporary',
    preHandler: [app.requireAdmin],
    handler: async (req) => {
      const id = parseId((req.params as { id: string }).id);
      const body = parseZod(temporarySchema, req.body);
      if (body.temporary) {
        throw new ValidationError('temporary can only be turned off; register a new temporary host instead', {
          param: 'temporary',
        });
      }
      const host = await hostService.keepTemporaryHost(id);
      return { host: hostToWire(host) };
    },
  });

  // ─── #11 POST /admin/hosts/:id/auto-update ───
  app.route({
    method: 'POST',
    url: '/admin/hosts/:id/auto-update',
    preHandler: [app.requireAdmin],
    handler: async (req) => {
      const id = parseId((req.params as { id: string }).id);
      const body = parseZod(autoUpdateSchema, req.body);
      const override = body.override === undefined ? null : (body.override as boolean | null);
      const host = await hostService.setAutoUpdateOverride(id, override);
      return { host: hostToWire(host) };
    },
  });

  // ─── POST /admin/hosts/:id/launch-picker ───
  app.route({
    method: 'POST',
    url: '/admin/hosts/:id/launch-picker',
    preHandler: [app.requireAdmin],
    handler: async (req) => {
      const id = parseId((req.params as { id: string }).id);
      const body = parseZod(launchPickerSchema, req.body);
      const host = await hostService.setLaunchPickerOverride(id, body.override as boolean | null);
      return { host: hostToWire(host) };
    },
  });

  // ─── #12 POST /admin/hosts/:id/insecure/enable ───
  app.route({
    method: 'POST',
    url: '/admin/hosts/:id/insecure/enable',
    preHandler: [app.requireAdmin],
    handler: async (req) => {
      const id = parseId((req.params as { id: string }).id);
      const body = parseZod(insecureEnableSchema, req.body);
      const host = await insecure.enable(id, body.duration_minutes ?? null);
      return { host: hostToWire(host) };
    },
  });

  // ─── #13 POST /admin/hosts/:id/insecure/disable ───
  app.route({
    method: 'POST',
    url: '/admin/hosts/:id/insecure/disable',
    preHandler: [app.requireAdmin],
    handler: async (req) => {
      const id = parseId((req.params as { id: string }).id);
      const host = await insecure.disable(id);
      return { host: hostToWire(host) };
    },
  });

  // ─── #25 POST /admin/hosts/insecure/window ───
  // Open (or re-set) the fleet-wide window. Re-opening replaces the deadline
  // rather than extending it, so pressing the button twice cannot drift past
  // the end of the working day.
  app.route({
    method: 'POST',
    url: '/admin/hosts/insecure/window',
    preHandler: [app.requireAdmin],
    handler: async (req) => {
      const body = parseZod(fleetWindowOpenSchema, req.body);
      const result = await insecure.openFleetWindow(
        body.duration_minutes ?? DEFAULT_FLEET_WINDOW_MINUTES,
      );
      return {
        fleet_window: {
          open: true,
          until: result.until.toISOString(),
          window_minutes: result.windowMinutes,
          hosts_opened: result.hostsOpened,
          approvals_resolved: result.approvalsResolved,
        },
      };
    },
  });

  // ─── #26 POST /admin/hosts/insecure/window/close ───
  app.route({
    method: 'POST',
    url: '/admin/hosts/insecure/window/close',
    preHandler: [app.requireAdmin],
    handler: async () => {
      const result = await insecure.closeFleetWindow('manual');
      return {
        fleet_window: {
          open: false,
          closed: result.closed,
          hosts_disabled: result.hosts,
          domains_expired: result.domains,
        },
      };
    },
  });

  // ─── #14 GET /admin/insecure-approvals/pending ───
  app.route({
    method: 'GET',
    url: '/admin/insecure-approvals/pending',
    preHandler: [app.requireAdmin],
    handler: async () => {
      const rows = await insecure.listPending();
      // Every request stays listed (the access box shows the ones nobody waits on); the count is
      // the ones that wait on the operator, under the rule every surface counts with.
      return { requests: rows, needs_operator: actionableRequestCount(rows, Date.now()) };
    },
  });

  // ─── #15 POST /admin/insecure-approvals/:id/allow-domain ───
  app.route({
    method: 'POST',
    url: '/admin/insecure-approvals/:id/allow-domain',
    preHandler: [app.requireAdmin],
    handler: async (req) => {
      const id = parseId((req.params as { id: string }).id);
      const body = parseZod(allowDomainSchema, req.body);
      const result = await insecure.allowDomain(
        id,
        body.domain ?? null,
        body.duration_minutes ?? null,
        body.permanent === true,
      );
      return {
        request: { id: result.requestId, status: 'approved' },
        host: hostToWire(result.host),
        domain: {
          id: result.domain.id,
          domain: result.domain.domain,
          enabled_until: result.domain.enabled_until,
          window_minutes: result.domain.window_minutes,
        },
        cleared_request_ids: result.clearedRequestIds,
      };
    },
  });

  // ─── #16 POST /admin/insecure-approvals/:id/approve ───
  app.route({
    method: 'POST',
    url: '/admin/insecure-approvals/:id/approve',
    preHandler: [app.requireAdmin],
    handler: async (req) => {
      const id = parseId((req.params as { id: string }).id);
      const body = parseZod(approveSchema, req.body);
      const result = await insecure.approve(id, body.duration_minutes ?? null);
      return {
        request: { id: result.requestId, status: 'approved' },
        host: hostToWire(result.host),
      };
    },
  });

  // ─── #17 POST /admin/insecure-approvals/:id/deny ───
  app.route({
    method: 'POST',
    url: '/admin/insecure-approvals/:id/deny',
    preHandler: [app.requireAdmin],
    handler: async (req) => {
      const id = parseId((req.params as { id: string }).id);
      const result = await insecure.deny(id);
      return {
        request: { id: result.requestId, status: 'denied' },
      };
    },
  });

  // ─── #18 POST /admin/insecure-domain-allows/:id/revoke ───
  app.route({
    method: 'POST',
    url: '/admin/insecure-domain-allows/:id/revoke',
    preHandler: [app.requireAdmin],
    handler: async (req) => {
      const id = parseId((req.params as { id: string }).id);
      const allow = await insecure.revokeDomain(id);
      return {
        domain: {
          id: allow.id,
          domain: allow.domain,
          revoked_at: allow.revoked_at,
        },
      };
    },
  });

  // ─── #19 POST /admin/hosts/:id/curl-insecure ───
  app.route({
    method: 'POST',
    url: '/admin/hosts/:id/curl-insecure',
    preHandler: [app.requireAdmin],
    handler: async (req) => {
      const id = parseId((req.params as { id: string }).id);
      const body = parseZod(allowSchema, req.body);
      const host = await hostService.setCurlInsecure(id, body.allow);
      return { host: hostToWire(host) };
    },
  });

  // ─── #20 POST /admin/hosts/:id/browser ───
  app.route({
    method: 'POST',
    url: '/admin/hosts/:id/browser',
    preHandler: [app.requireAdmin],
    handler: async (req) => {
      const id = parseId((req.params as { id: string }).id);
      const body = parseZod(browserAccessSchema, req.body);
      const host = await hostService.setBrowserAccess(id, body.browser_access);
      return { host: hostToWire(host) };
    },
  });

  // ─── #21 POST /admin/hosts/:id/reverse-dns ───
  app.route({
    method: 'POST',
    url: '/admin/hosts/:id/reverse-dns',
    preHandler: [app.requireAdmin],
    handler: async (req) => {
      const id = parseId((req.params as { id: string }).id);
      const body = parseZod(reverseDnsSchema, req.body);
      const mode = parseReverseDnsModeInput(body.mode);
      if (mode === null) {
        throw new ValidationError('mode must be one of: global, enabled, disabled', {
          param: 'mode',
        });
      }
      const host = await hostService.setReverseDnsMode(id, mode);
      return { host: hostToWire(host) };
    },
  });

  // ─── #21 POST /admin/hosts/:id/model ───
  app.route({
    method: 'POST',
    url: '/admin/hosts/:id/model',
    preHandler: [app.requireAdmin],
    handler: async (req) => {
      const id = parseId((req.params as { id: string }).id);
      const body = parseZod(modelOverridesSchema, req.body);
      const includesClaude = Object.prototype.hasOwnProperty.call(
        (req.body ?? {}) as object,
        'claude_model_override',
      );
      const host = await hostService.setModelOverrides(id, {
        model_override: body.model_override === undefined ? undefined : body.model_override,
        reasoning_effort_override:
          body.reasoning_effort_override === undefined ? undefined : body.reasoning_effort_override,
        claude_model_override:
          body.claude_model_override === undefined ? undefined : body.claude_model_override,
        includeClaudeOverride: includesClaude,
        grok_model_override: body.grok_model_override,
        kimi_model_override: body.kimi_model_override,
        grok_reasoning_effort_override: body.grok_reasoning_effort_override,
        kimi_reasoning_effort_override: body.kimi_reasoning_effort_override,
        ...(body.claude_reasoning_effort_override === null ? { clear_claude_reasoning_effort_override: true } : {}),
      });
      return { host: hostToWire(host) };
    },
  });

  // ─── #22/#23 POST /admin/hosts/:id/{codex,claude,grok,kimi}-version ───
  // `selection` (or the engine's own `*_client_version_override` field) names a
  // version; blank, null, "global", "fleet" or "default" clears the pin.
  const versionOverride = (engine: Engine) => {
    const field = (engine === ENGINE_CODEX ? 'client_version_override' : `${engine}_client_version_override`) as
      | 'client_version_override'
      | 'claude_client_version_override'
      | 'grok_client_version_override'
      | 'kimi_client_version_override';
    return async (req: FastifyRequest) => {
      const id = parseId((req.params as { id: string }).id);
      const body = parseZod(versionSelectionSchema, req.body);
      const raw = body.selection ?? body[field] ?? null;
      const selection = typeof raw === 'string' ? raw.trim() : null;
      const isGlobal =
        selection === null || selection === '' || ['global', 'fleet', 'default'].includes(selection.toLowerCase());
      return { host: hostToWire(await hostService.setVersionOverride(id, engine, isGlobal ? null : selection)) };
    };
  };
  app.post('/admin/hosts/:id/codex-version', { preHandler: [app.requireAdmin] }, versionOverride(ENGINE_CODEX));
  app.post('/admin/hosts/:id/claude-version', { preHandler: [app.requireAdmin] }, versionOverride(ENGINE_CLAUDE));
  app.post('/admin/hosts/:id/grok-version', { preHandler: app.requireAdmin }, versionOverride(ENGINE_GROK));
  app.post('/admin/hosts/:id/kimi-version', { preHandler: app.requireAdmin }, versionOverride(ENGINE_KIMI));

  // ─── #24 POST /admin/hosts/:id/agents-version ───
  app.route({
    method: 'POST',
    url: '/admin/hosts/:id/agents-version',
    preHandler: [app.requireAdmin],
    handler: async (req) => {
      const id = parseId((req.params as { id: string }).id);
      const body = parseZod(versionSelectionSchema, req.body);
      const raw = body.selection ?? body.agents_document_id_override ?? null;
      let selection: string | number | null = null;
      if (typeof raw === 'string') {
        const t = raw.trim().toLowerCase();
        if (t === '' || t === 'global' || t === 'fleet' || t === 'default') selection = null;
        else selection = raw.trim();
      } else if (typeof raw === 'number') {
        selection = raw;
      }
      const host = await hostService.setAgentsDocumentOverride(id, selection);
      return { host: hostToWire(host) };
    },
  });

  // ─── GET/PUT /admin/hosts/:id/agents-extra ───
  // Optional per-host instructions appended to the fleet AGENTS.md / CLAUDE.md
  // this host receives (every engine). Kept out of `hostToWire` on purpose: up
  // to 32 KiB of prose has no business riding every host list response.
  app.get('/admin/hosts/:id/agents-extra', { preHandler: app.requireAdmin }, async (req) => {
    const id = parseId((req.params as { id: string }).id);
    const host = await hostService.requireById(id);
    return { host_id: host.id, fqdn: host.fqdn, ...summarizeHostAgentsExtra(host.agentsExtra) };
  });
  app.put('/admin/hosts/:id/agents-extra', { preHandler: app.requireAdmin }, async (req) => {
    const id = parseId((req.params as { id: string }).id);
    const body = parseZod(agentsExtraSchema, req.body);
    const host = await hostService.setAgentsExtra(id, body.content);
    return { host_id: host.id, fqdn: host.fqdn, ...summarizeHostAgentsExtra(host.agentsExtra) };
  });

  // ─── GET/PUT /admin/hosts/:id/secret-scope ───
  // Optional allowlist of fleet secrets this host's agents may list, read,
  // store and delete over MCP (services/secret-scope.ts). Admin paths ignore it.
  app.get('/admin/hosts/:id/secret-scope', { preHandler: app.requireAdmin }, async (req) => {
    const id = parseId((req.params as { id: string }).id);
    return secretScopeToWire(await hostService.requireById(id));
  });
  app.put('/admin/hosts/:id/secret-scope', { preHandler: app.requireAdmin }, async (req) => {
    const id = parseId((req.params as { id: string }).id);
    const body = parseZod(secretScopeSchema, req.body);
    return secretScopeToWire(await hostService.setSecretScope(id, body.scope));
  });
}
