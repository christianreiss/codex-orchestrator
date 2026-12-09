import { drainActive } from '../../services/account-drain.js';
import { rescueAccess, rescueHostId, isRescueMediaHost, verifyRescueToken } from '../../services/rescue-identity.js';
import { extractApiKey, hashApiKey } from '../../util/api-key-helpers.js';
import { decryptOrNull } from '../../security/secret-box.js';
import { bindOwnerHostPrincipal, resolveOwnerHost } from '../../control-plane/state/admission.js';
import { addOwnerResponseProof } from '../../control-plane/state/runtime.js';
import { ownedEngineState } from '../../control-plane/state/messaging.js';
import { UnauthorizedError, ForbiddenError } from '../../http/errors.js';
import { insecureWindowActive } from '../../services/insecure-window.js';
import { quotaSnapshot } from '../../services/quota-observation.js';
import { appendAuditLog, persistAuditLog } from '../../services/audit-log.js';
import { ownerRuntimeFor } from '../../control-plane/state/runtime.js';
import { recordAuthCall, flushAuthCalls, uninstallOwnedHost } from './owner.js';
import { readQuotaPolicy } from '../../services/quota-policy.js';
import { ProviderAccountsService } from '../../services/provider-accounts.js';
import { AccountSwitchService, accountSwitchNoticeContent, readLiveSwitch } from '../../services/account-switch.js';
import { accountProverFor, SERVER_RENEWAL_MIN_VALIDITY_S } from '../../services/account-live-proof.js';
import { accountProof, proofInput } from '../../services/account-proof.js';
import { decodeSwitchModes, encodeLeaseModes } from '../../services/account-policy.js';
import { quotaContinuationPending } from '../../services/watchdog-lifecycle.js';
import { reconcileQuotaExhaustion } from '../../services/quota-exhaustion.js';
import { noteEarlyReset } from '../../services/quota-reset-early.js';
import { AgentMessagingService } from '../../services/agent-messaging.js';
import { quotaNoticeId } from '../../ops/quota-worker.js';
import { hostWithCallerWrapper } from '../../services/host-wrapper-capabilities.js';
import { createPooledAuthStoreService as createCanonicalAuthStoreService } from '../../services/pooled-auth-store.js';
import { advicePool, readQuotaAdvice, quotaAdviceSnapshot, type AdvicePool } from '../../services/quota-advice.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { join, resolve } from 'node:path';
import { and, eq, inArray, isNull, desc, sql } from 'drizzle-orm';
import {
  providerAccounts,
  authPayloads,
  hostAuthDigests,
  hostAuthStates,
  hosts as hostsTable,
  installTokens,
  type Host,
} from '../../db/schema.js';
import type { RouteContext } from '../index.js';
import { ApiError, ValidationError, ServiceUnavailableError } from '../../http/errors.js';
import { compareRfc3339, nowIso, parseRfc3339Millis } from '../../util/timestamp.js';
import { isEngine, type Engine, ENGINES, ENGINE_CLAUDE, ENGINE_CODEX, ENGINE_GROK, ENGINE_KIMI } from '../../util/engine.js';
import { createGrokAuthOwner } from '../../services/grok-auth-owner.js';
import { createKimiAuthOwner } from '../../services/kimi-auth-owner.js';
import { resolveProviderAccount } from '../../services/provider-account-reference.js';
import { grokProjectionMetadata } from '../../services/grok-auth.js';
import { kimiProjectionMetadata, kimiSwitchInPlace } from '../../services/kimi-auth.js';
import { wsPublisher } from '../../ws/publisher.js';

import { ClientVersionsService } from '../../services/client-versions.js';
import { createHostAuthService } from '../../services/host-auth.js';
import { createInsecureWindowService } from '../../services/insecure-window.js';
import { SettingsService } from '../../services/settings.js';
import {
  applyHostVersionPolicy,
  createVersionSnapshotService,
  type VersionSnapshot,
} from '../../services/version-snapshot.js';
import { createHostSyncService } from '../../services/host-sync.js';
import { HostAgentsService } from '../../services/host-agents.js';
import { HostClaudeArtifactsService, type ArtifactDigestMap } from '../../services/host-claude-artifacts.js';
import { HostSkillsService } from '../../services/host-skills.js';
import { normalizeKind } from '../../services/claude-frontmatter.js';
import { HostSessionsService } from '../../services/host-sessions.js';
import { createRunnerValidationService, extractAuthPayload } from '../../services/runner-validation.js';
import { createRunnerClient } from '../../services/runner-client.js';
import {
  assertReasonableLastRefresh,
  touchHostAuthFields,
  touchHostAuthState,
} from '../../services/canonical-auth-store.js';
import { createWrapperBinRegistry } from '../../services/wrapper-bin-registry.js';
import { projectWrapperVersionSnapshot } from '../../services/wrapper-version-projection.js';
import { ChatGptUsageService, normalizeChatGptUsageSnapshot } from '../../services/chatgpt-usage.js';
import { CLAUDE_SHORT_WINDOW_MS, CLAUDE_WEEKLY_WINDOW_MS, ClaudeUsageService, normalizeClaudeUsageSnapshot, reportedClaudeWindow } from '../../services/claude-usage.js';
import { parseCedarEmber } from '../../services/banked-resets/claude.js';
import { applyBankedResetReading } from '../../services/banked-resets/store.js';
import { hostBankedResets } from '../../services/banked-resets/host.js';
import { grokUsageAuthFields, readGrokUsage } from '../../services/grok-usage.js';
import { kimiUsageAuthFields, readKimiUsage } from '../../services/kimi-usage.js';
import { accountPaceCell, hostPaceSummary, readEnginePace, statuslinePace } from '../../services/quota-pace/cache.js';
import {
  activeHostEngines,
  assertHostEngineAssigned,
  assertHostEngineEnabled,
  disabledEngines,
  hostEnginesList,
  type FleetEngineState,
} from '../../services/host-engine-policy.js';
import { readFleetEngineState } from '../../services/engine-switch.js';
import { inspectCredential } from '../../services/auth-generation.js';
import { resolveAuthRequestEngine } from './engine-resolution.js';
import { parseHostLoginRejection } from '../../services/host-login-rejection.js';
import { resolveWrapperPlatform } from '../../util/wrapper-platform.js';
import { suspendAgentMessagingRuntimeLocked } from '../../services/agent-messaging.js';

/**
 * The credential a switch commit returns, per engine: the full canonical head
 * where the host owns the refresh (Claude, Codex), the access-only projection
 * where the server is the single refresher (Grok, Kimi). Null: no branch, the
 * commit is refused before the binding moves.
 */
export function switchCommitShape(engine: Engine): 'canonical' | 'projection' | null {
  switch (engine) {
    case ENGINE_CLAUDE:
    case ENGINE_CODEX:
      return 'canonical';
    case ENGINE_GROK:
    case ENGINE_KIMI:
      return 'projection';
    default: {
      const unknown: never = engine;
      void unknown;
      return null;
    }
  }
}

/**
 * Registers the wrapper-facing /auth (+ /sync/*) routes. The legacy PHP
 * AuthService is split across:
 *   - host-auth         (validate API key → host row)
 *   - insecure-window   (sliding window + grace + approval)
 *   - runner-validation (canonical payload + digest)
 *   - host-sync         (sync envelope content)
 *   - version-snapshot  (versions block)
 *
 * /auth is the wrapper's "what's the latest canonical auth blob" probe;
 * `command=retrieve` (default) compares the host's submitted digest to the
 * canonical one; `command=store` accepts an upload and (if the runner is
 * configured) verifies it before persisting.
 */
export async function registerAuthRoutes(app: FastifyInstance, ctx: RouteContext): Promise<void> {
  app.addHook('onClose', async () => {
    const owner = ownerRuntimeFor(ctx.db);
    if (owner) await flushAuthCalls(owner);
  });
  const insecure = createInsecureWindowService({ db: ctx.db, env: ctx.env });
  const hostAuth = createHostAuthService({ db: ctx.db, env: ctx.env, insecure });
  const clientVersions = new ClientVersionsService(new SettingsService(ctx.db), app.log);
  const versions = createVersionSnapshotService({
    db: ctx.db,
    installationId: ctx.env.INSTALLATION_ID ?? null,
    refreshLatestClientVersion: async (engine) => {
      await clientVersions.availableClientVersion(false, engine);
    },
  });
  const syncService = createHostSyncService({ db: ctx.db, versions });
  const binRoot = ctx.env.DATA_ROOT
    ? join(ctx.env.DATA_ROOT, 'wrapper', 'v2', 'bin')
    : resolve(import.meta.dirname, '..', '..', '..', '..', 'storage', 'wrapper', 'v2', 'bin');
  const binaries = createWrapperBinRegistry({ binRoot });
  const requestVersions = (req: FastifyRequest, host: Host, reuse = false): RequestVersionProjector => {
    const platform = resolveWrapperPlatform(req.headers);
    const publicBaseUrl = resolvePublicBaseUrl(req, ctx.env.PUBLIC_BASE_URL);
    const summaries = new Map<Engine, Promise<VersionSnapshot>>();
    const projections = new Map<Engine, Promise<VersionSnapshot>>();
    const invalidate = () => {
      summaries.clear();
      projections.clear();
    };
    const summary = (engine: Engine): Promise<VersionSnapshot> => {
      if (!reuse) return versions.summary(engine);
      let pending = summaries.get(engine);
      if (!pending) {
        pending = versions.summary(engine).catch((error) => {
          invalidate();
          throw error;
        });
        summaries.set(engine, pending);
      }
      return pending;
    };
    const project: RequestVersionProjector = Object.assign(
      (engine: Engine): Promise<VersionSnapshot> => {
        const cached = projections.get(engine);
        if (cached) return cached;
        const pending = (async () =>
          applyHostVersionPolicy(
            await projectWrapperVersionSnapshot({
              snapshot: await summary(engine),
              engine,
              platform,
              publicBaseUrl,
              binaries,
            }),
            host,
            engine,
          ))().catch((error) => {
          invalidate();
          throw error;
        });
        if (reuse) projections.set(engine, pending);
        return pending;
      },
      { summary, invalidate },
    );
    return project;
  };
  const agentsService = new HostAgentsService(ctx.db, {
    publicBaseUrl: ctx.env.PUBLIC_BASE_URL ?? null,
    keyring: ctx.keyring,
  });
  const sessionsService = new HostSessionsService(ctx.db);
  const claudeArtifactsService = new HostClaudeArtifactsService(ctx.db);
  const skillsService = new HostSkillsService(ctx.db);
  const runnerValidation = createRunnerValidationService({ db: ctx.db, keyring: ctx.keyring });
  const runner = createRunnerClient({ env: ctx.env });
  const authStore = createCanonicalAuthStoreService({
    db: ctx.db,
    keyring: ctx.keyring,
    runnerValidation,
    runner,
  });

  const accounts = new ProviderAccountsService(ctx.db, ctx.keyring);
  /** How many other accounts a new launch tries when its pick cannot be used (`POST /auth/sessions`). */
  const LAUNCH_FALLBACK_ATTEMPTS = 2;
  // Explicit host and agent requests prove an unproven target live first.
  const switches = new AccountSwitchService(ctx.db, ctx.keyring, { prover: accountProverFor(ctx) });
  // Binding generation, pending switch and (for pools) the quota recommendation.
  // Claude always; another engine only when its live switching is on and
  // every launch of the scope advertises a switch mode, so that with the
  // setting off its answers stay exactly what they were.
  const sessionExtras = async (hostId: number, engine: Engine, sessionId: unknown) => {
    if (typeof sessionId !== 'string') return {};
    if (engine !== ENGINE_CLAUDE && !(await switches.liveForSession(hostId, engine, sessionId).catch(() => false))) return {};
    return await switches.sessionBinding(hostId, engine, sessionId).catch(() => ({}));
  };
  // A media identity is deliberately recognized only on this route. Neither
  // generic host authentication nor communicator/MCP accepts the derived key.
  app.post('/rescue/v1/session', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    await assertApiNotDisabled(versions);
    const payload = readPayload(req.body);
    const { engine, action } = payload;
    if (engine !== 'codex' && engine !== 'claude') throw new ValidationError('Unknown rescue engine');
    if (action !== 'start' && action !== 'release' && action !== 'heartbeat' && action !== 'version')
      throw new ValidationError('Unknown rescue action');
    const token = extractApiKey(req.headers) ?? '';
    const id = rescueHostId(token);
    const [row] = await ctx.db.select().from(hostsTable).where(eq(hostsTable.id, id)).limit(1);
    const key = row && isRescueMediaHost(row) ? decryptOrNull(row.apiKeyEnc, ctx.keyring) : null;
    if (!row || !key || !verifyRescueToken(id, key, token)) throw new UnauthorizedError('Invalid rescue identity');
    // Check approval before auth can bind a roaming IP. Release and version
    // never need provider material or an IP change.
    // SQL stores the encrypted key. The owner holds the current host policy,
    // including window deadlines that may differ from persisted timestamps.
    const owner = ownerRuntimeFor(ctx.db);
    let host = owner ? resolveOwnerHost(ctx.db, hashApiKey(key), key) : { ...row, apiKey: key, apiKeyEnc: null };
    if (!host || host.id !== id || !isRescueMediaHost(host) || host.status !== 'active' ||
        (host.expiresAt && Date.parse(host.expiresAt) <= Date.now()))
      throw new UnauthorizedError('Inactive rescue identity');
    const launch = action === 'start' || action === 'heartbeat';
    if (launch && !insecureWindowActive(host)) throw new ForbiddenError('Open the rescue host window in the fleet portal', 'rescue_approval_required');
    if (launch) {
      host = await hostAuth.authenticate({
        headers: { authorization: 'Bearer ' + key }, method: 'POST', clientIp: req.clientIp, query: {},
      } as FastifyRequest);
      if (!isRescueMediaHost(host) || !insecureWindowActive(host))
        throw new ForbiddenError('Rescue access closed', 'rescue_approval_required');
    }
    if (owner) {
      bindOwnerHostPrincipal(ctx.db, host, launch);
      addOwnerResponseProof('rescue-policy', snapshot => {
        const current = snapshot.hosts.get(id);
        if (!current || !isRescueMediaHost(current)) throw new UnauthorizedError('Rescue identity changed');
        if (action !== 'release') assertHostEngineEnabled(current, engine, ownedEngineState(snapshot));
      });
    }
    if (action !== 'release') assertHostEngineEnabled(host, engine, await readFleetEngineState(ctx.db));
    if (action === 'version') {
      const policy = applyHostVersionPolicy(await versions.summary(engine), host, engine);
      return { host: host.fqdn, version: policy.client_version_override ?? policy.client_version, auto_update: policy.auto_update_enabled };
    }
    const session = opaqueId(payload.session_id, 'session_id');
    if (action === 'release') {
      await accounts.release(id, engine, session);
      return { released: true };
    }
    if (action === 'heartbeat') {
      await accounts.heartbeat(id, engine, session);
      return { active: true };
    }
    const quota = await readQuotaControls(ctx, false, engine);
    const lease = await accounts.acquire(id, engine, 'rescue-media', session, quota.quota_limit_percent, undefined, 'timed');
    try {
      const canonical = await runnerValidation.resolveCanonicalPayload(engine, lease.account.id);
      const auth = canonical ? runnerValidation.canonicalAuthFromPayload(canonical) : null;
      return rescueAccess(engine, auth);
    } catch (error) {
      await accounts.release(id, engine, session);
      throw error;
    }
  });
  // Launch reservations are idempotent and scoped to a local auth directory.
  app.post('/auth/sessions', async (req) => {
    await assertApiNotDisabled(versions);
    const host = await hostAuth.authenticate(req);
    const payload = readPayload(req.body);
    const engine = resolveAuthRequestEngine(req, payload);
    assertHostEngineEnabled(host, engine, await readFleetEngineState(ctx.db));
    await maybeEnforceInsecure(insecure, host, 'retrieve', req.clientIp, unattendedRequest(req));
    const scope = opaqueId(payload.scope_id, 'scope_id');
    const sessionId = opaqueId(payload.session_id, 'session_id');
    let quota = await readQuotaControls(ctx, host.vip === 1, engine);
    const preferred = accountIdFrom(payload.account_id);
    if (
      payload.ownership_mode !== undefined &&
      payload.ownership_mode !== 'timed' &&
      payload.ownership_mode !== 'connection'
    )
      throw new ValidationError('ownership_mode must be timed or connection', { param: 'ownership_mode' });
    // Old wrappers cannot establish a provider attachment before their first
    // auth confirmation. Connection ownership requires explicit negotiation.
    const ownershipMode = payload.ownership_mode === 'connection' ? 'connection' : 'timed';
    // What this launch can do on a switch (live, restart), and a soft choice
    // of account for it (`<engine> accounts use` while live switching is off).
    // `switch_modes_pending: true` (cxx 0.9.222): no modes yet, stated by
    // POST /auth/sessions/modes once the switch supervisor runs.
    encodeLeaseModes(payload.switch_modes, payload.switch_modes_pending);
    const prefer = payload.prefer_account_id === undefined || payload.prefer_account_id === null ? undefined : accountIdFrom(payload.prefer_account_id);
    if (payload.prefer_account_id !== undefined && payload.prefer_account_id !== null && prefer === undefined)
      throw new ValidationError('prefer_account_id must be an account ID', { param: 'prefer_account_id' });
    // A launch whose picked account turns out unusable (Grok/Kimi: the
    // central refresh is refused; Claude/Codex: no servable verified head)
    // is retried here on another account, at most LAUNCH_FALLBACK_ATTEMPTS
    // times, each audited (`provider_account.launch_fallback`). Only a NEW
    // scope without an explicit `account_id` falls back: a launch joining a
    // live scope keeps the scope's account (the policy moves the whole scope),
    // and a transient failure (runner down, timeout) is answered as before.
    const exclude: number[] = [];
    // The fleet-wide launch threshold: `quota` is re-read per account below,
    // and that limit is lowered by the account's reserve, which the pool
    // scores already carry (a retry must not count the reserve twice).
    const threshold = quota.quota_limit_percent;
    for (let attempt = 0; ; attempt += 1) {
      const lease = await accounts.acquire(
        host.id,
        engine,
        scope,
        sessionId,
        threshold,
        preferred,
        ownershipMode,
        { switchModes: payload.switch_modes, switchModesPending: payload.switch_modes_pending, prefer: exclude.length ? undefined : prefer, exclude },
      );
      const mayFallBack = preferred === undefined && !lease.joined && attempt < LAUNCH_FALLBACK_ATTEMPTS;
      // A launch that joined (or restated) without a mode the scope shares
      // leaves a pending switch nobody executes: withdrawn.
      if (lease.joined) await switches.withdrawUnexecutable(host.id, engine, scope).catch(() => false);
      const fallBack = async (code: string, reason: string | null) => {
        exclude.push(lease.account.id);
        await appendAuditLog(ctx.db, {
          hostId: host.id,
          engine,
          action: 'provider_account.launch_fallback',
          details: JSON.stringify({ engine, account_id: lease.account.id, scope_id: scope, session_id: sessionId, code, reason, attempt: attempt + 1, excluded: [...exclude] }),
          createdAt: nowIso(),
        }).catch((err) => req.log.warn({ err }, 'launch fallback audit failed'));
      };
      const who = { account_label: lease.account.label, account_email: lease.account.providerEmail ?? (lease.account.label.includes('@') ? lease.account.label : null) };
      quota = await readQuotaControls(ctx, host.vip === 1, engine, lease.account.id);
      if (engine === ENGINE_GROK || engine === ENGINE_KIMI) {
        try {
          const snapshot = await (engine === ENGINE_KIMI ? createKimiAuthOwner : createGrokAuthOwner)({ db: ctx.db, keyring: ctx.keyring, runner }).ensureFresh({
            accountId: lease.account.id,
            sourceHostId: host.id,
            sessionId,
            bootstrapSession: true,
          });
          const kimiUsage = engine === ENGINE_KIMI ? await readKimiUsage(ctx.db, lease.account.id) : null;
          // A fallback may have obtained a different account since startup metadata.
          // Advice about that lease is optional and cannot invalidate its credentials.
          const comparison = await readAuthQuotaSnapshots(
            ctx, host, engine, lease.account.id, quota.quota_unlimited,
            kimiUsage ? kimiUsageAuthFields(kimiUsage) : undefined,
          ).catch((err) => {
            req.log.warn({ err, engine }, 'launch quota advice unavailable');
            return null;
          });
          return {
            account_id: lease.account.id,
            ...who,
            session_id: sessionId,
            ownership_mode: 'ownership_mode' in lease ? lease.ownership_mode : 'timed',
            expires_at: lease.expires_at,
            access_expires_at: snapshot.expires_at,
            auth: snapshot.auth,
            canonical_digest: snapshot.digest,
            canonical_last_refresh: snapshot.last_refresh,
            canonical_generation: snapshot.canonical_generation,
            access_token_digest: snapshot.access_token_digest,
            verification_state: 'verified',
            refresh_state: snapshot.refresh_state,
            ...(comparison && { quota_advice: comparison.quota_advice }),
            usage: kimiUsage ?? { supported: false },
            adoption_report: true,
            modes_restate: true,
            ...quota,
            ...(await sessionExtras(host.id, engine, sessionId)),
          };
        } catch (error) {
          await accounts.release(host.id, engine, sessionId);
          const code = (error as { code?: unknown }).code;
          // Definitive: the refresh grant was refused, or the account cannot serve at all.
          if (mayFallBack && (code === 'grok_login_required' || code === 'kimi_login_required' || code === 'account_unavailable')) {
            await fallBack(String(code), error instanceof Error ? error.message : null);
            continue;
          }
          throw error;
        }
      }
      const row = await runnerValidation.resolveCanonicalPayload(engine, lease.account.id);
      const auth = row ? runnerValidation.canonicalAuthFromPayload(row) : null;
      // A launch that joins a live scope shares its credentials file and with it
      // the scope's account, also one that was paused or lost its verification
      // meanwhile. It cannot be bound elsewhere on its own; the policy moves the
      // whole scope, and this launch then carries the directive like its siblings.
      const unusable = lease.account.state !== 'enabled' || row?.verificationState !== 'verified';
      if (!row || !auth || (unusable && mayFallBack)) await accounts.release(host.id, engine, sessionId);
      if (unusable && (await readLiveSwitch(ctx.db, engine)))
        await switches.evaluate(engine).catch((err) => app.log.warn({ err }, 'account policy evaluation failed'));
      if (mayFallBack && (!row || !auth || unusable)) {
        await fallBack(!row || !auth ? 'no_credentials' : 'head_unusable', row?.verificationReason ?? null);
        continue;
      }
      if (!row || !auth) throw new ServiceUnavailableError('Selected account is unavailable', 'account_unavailable');
      return {
        account_id: lease.account.id,
        ...who,
        session_id: sessionId,
        ownership_mode: 'ownership_mode' in lease ? lease.ownership_mode : 'timed',
        expires_at: lease.expires_at,
        auth,
        canonical_digest: row.sha256,
        canonical_last_refresh: row.lastRefresh,
        verification_state: row.verificationState,
        adoption_report: true,
        modes_restate: true,
        ...quota,
        ...(await sessionExtras(host.id, engine, sessionId)),
      };
    }
  });
  // POST /auth/sessions/adopted — the launch's native CLI now runs on the
  // credentials of this binding (cxx 0.9.222+; docs/interface-api.md →
  // Native adoption). Idempotent; continuations after a switch wait for it.
  app.post('/auth/sessions/adopted', async (req) => {
    await assertApiNotDisabled(versions);
    const host = await hostAuth.authenticate(req);
    const payload = readPayload(req.body);
    const engine = resolveAuthRequestEngine(req, payload);
    // From a running session, like a heartbeat: also on a suspended engine.
    assertHostEngineAssigned(host, engine);
    await maybeEnforceInsecure(insecure, host, 'retrieve', req.clientIp, true);
    const sessionId = opaqueId(payload.session_id, 'session_id');
    const accountId = accountIdFrom(payload.account_id);
    if (accountId === undefined) throw new ValidationError('account_id is required', { param: 'account_id' });
    const generation = payload.binding_generation;
    if (typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation < 1)
      throw new ValidationError('binding_generation must be a positive integer', { param: 'binding_generation' });
    // What the wrapper observed (cxx 0.9.222: request, reload, reattach,
    // principal, resume). Informational: any adoption report counts the same;
    // a value this server does not know is kept for the answer, not refused.
    const evidence = payload.evidence;
    if (evidence !== undefined && evidence !== null && (typeof evidence !== 'string' || !/^[a-z][a-z_]{0,31}$/.test(evidence)))
      throw new ValidationError('evidence must be a short lower-case word', { param: 'evidence' });
    const adopted = await switches.recordAdoption({ hostId: host.id, engine, sessionId, accountId, generation });
    return { ...adopted, evidence: typeof evidence === 'string' ? evidence : null };
  });
  // POST /auth/sessions/modes — restates this lease's `switch_modes` without
  // an acquire (cxx 0.9.222+; docs/interface-api.md → Restating switch
  // modes): no last-selection bump, no admission, no Grok/Kimi projection
  // refresh. Absent or empty modes: the launch cannot switch.
  app.post('/auth/sessions/modes', async (req) => {
    await assertApiNotDisabled(versions);
    const host = await hostAuth.authenticate(req);
    const payload = readPayload(req.body);
    const engine = resolveAuthRequestEngine(req, payload);
    // From a running session, like a heartbeat: also on a suspended engine.
    assertHostEngineAssigned(host, engine);
    await maybeEnforceInsecure(insecure, host, 'retrieve', req.clientIp, true);
    const sessionId = opaqueId(payload.session_id, 'session_id');
    return switches.restateModes({ hostId: host.id, engine, sessionId, switchModes: payload.switch_modes });
  });
  app.post('/auth/sessions/heartbeat', async (req) => {
    await assertApiNotDisabled(versions);
    const host = await hostAuth.authenticate(req);
    const payload = readPayload(req.body);
    const engine = resolveAuthRequestEngine(req, payload);
    // A fleet suspension refuses new leases but lets a running session keep
    // the one it holds; it does stop the server refreshing on its behalf.
    assertHostEngineAssigned(host, engine);
    // A lease heartbeat is a running session's timer, never an operator
    // launch: it must not open an approval nobody is there to answer.
    await maybeEnforceInsecure(insecure, host, 'retrieve', req.clientIp, true);
    const sessionId = opaqueId(payload.session_id, 'session_id');
    const heartbeat = await accounts.heartbeat(host.id, engine, sessionId);
    if (engine !== ENGINE_GROK && engine !== ENGINE_KIMI)
      return { ...heartbeat, ...(await sessionExtras(host.id, engine, sessionId)) };
    if (!(await readFleetEngineState(ctx.db))[engine]) return { ...heartbeat, refresh_state: 'suspended' };
    let snapshot: Awaited<ReturnType<ReturnType<typeof createKimiAuthOwner>['ensureFresh']>>;
    try {
      snapshot = await (engine === ENGINE_KIMI ? createKimiAuthOwner : createGrokAuthOwner)({ db: ctx.db, keyring: ctx.keyring, runner }).ensureFresh({
        accountId: heartbeat.account_id,
        sourceHostId: host.id,
        sessionId,
      });
    } catch (error) {
      // Kimi: the account was removed after the lease was renewed. The lease
      // holds and its directive is what moves the launch off, so the
      // heartbeat answers without credentials instead of failing.
      const account = engine === ENGINE_KIMI ? await resolveProviderAccount(ctx.db, heartbeat.account_id, engine) : null;
      if (engine !== ENGINE_KIMI || (account && account.state !== 'removed')) throw error;
      return { ...heartbeat, refresh_state: 'account_removed', ...(await sessionExtras(host.id, engine, sessionId)) };
    }
    return {
      ...heartbeat,
      canonical_generation: snapshot.canonical_generation,
      access_token_digest: snapshot.access_token_digest,
      access_expires_at: snapshot.expires_at,
      refresh_state: snapshot.refresh_state,
      ...(await sessionExtras(host.id, engine, sessionId)),
    };
  });
  app.post('/auth/sessions/release', async (req) => {
    await assertApiNotDisabled(versions);
    const host = await hostAuth.authenticate(req);
    const payload = readPayload(req.body);
    const engine = resolveAuthRequestEngine(req, payload);
    const sessionId = opaqueId(payload.session_id, 'session_id');
    const leaving = (await switches.scopeOf(host.id, engine, sessionId).catch(() => null)) ?? null;
    await accounts.release(host.id, engine, sessionId);
    // The launches left may share no mode any more (only pending ones remain).
    if (leaving) await switches.withdrawUnexecutable(host.id, engine, leaving).catch(() => false);
    return { status: 'ok' };
  });

  // POST /auth — primary wrapper probe.
  app.post('/auth', async (req) => {
    await assertApiNotDisabled(versions);
    const host = await hostAuth.authenticate(req);
    const payload = readPayload(req.body);
    const engine = resolveAuthRequestEngine(req, payload);
    assertHostEngineEnabled(host, engine, await readFleetEngineState(ctx.db));
    await enforceAccountSession(accounts, host.id, engine, payload);
    const command = normalizeCommand(payload.command);
    const enforcedHost = await maybeEnforceInsecure(insecure, host, command, req.clientIp, unattendedRequest(req));
    const projectedVersions = requestVersions(req, enforcedHost);

    const result =
      command === 'retrieve'
        ? await handleRetrieve(app, ctx, enforcedHost, payload, engine, runnerValidation, projectedVersions, authStore)
        : await handleStore(app, ctx, enforcedHost, payload, engine, authStore, runnerValidation, projectedVersions);
    return withPoolExtras(result, enforcedHost.id, engine, payload.session_id);
  });

  const withPoolExtras = async (
    result: Record<string, unknown>,
    hostId: number,
    engine: Engine,
    sessionId: unknown,
  ): Promise<Record<string, unknown>> => {
    if (!result || typeof result !== 'object') return result;
    const extras: Record<string, unknown> = await sessionExtras(hostId, engine, sessionId);
    const accountId = typeof result.account_id === 'number' ? result.account_id : null;
    if (accountId !== null) {
      try {
        const { boundAt, boundReason } = typeof sessionId === 'string' ? await switches.boundState(hostId, engine, sessionId) : { boundAt: null, boundReason: null };
        const live =
          engine === ENGINE_CLAUDE ||
          (typeof sessionId === 'string' && (await switches.liveForSession(hostId, engine, sessionId).catch(() => false)));
        const view = await switches.poolView(engine, accountId, undefined, boundAt, live, boundReason);
        // Cache only: the hot path never reads history; a cold cache omits pace.
        const pace = readEnginePace(engine);
        if (view.accounts.length > 1)
          extras.quota_pool = {
            recommendation: view.recommendation,
            policy: { mode: view.policy.mode, strategy: view.policy.strategy },
            bound_account_id: view.bound_account_id,
            headroom: view.headroom,
            launch_account_id: view.launch_account_id,
            live_switch: live,
            accounts: view.accounts.map((a) => ({
              id: a.id,
              label: a.label,
              state: a.state,
              verified: a.verified,
              short_used_percent: a.short_used_percent,
              short_resets_at: a.short_resets_at,
              weekly_used_percent: a.weekly_used_percent,
              weekly_resets_at: a.weekly_resets_at,
              fetched_at: a.fetched_at,
              score: a.score,
              emulation_blocked: a.emulation_blocked,
              drain: a.drain,
              ...(pace && accountPaceCell(pace, a.id) ? { pace: accountPaceCell(pace, a.id) } : {}),
            })),
            ...(pace ? { pace: hostPaceSummary(pace) } : {}),
          };
      } catch {
        // Pool details are advisory; the auth answer stands without them.
      }
    }
    return { ...result, ...extras };
  };

  // GET /auth/accounts — the engine's pool for `clx accounts` and agent tools.
  app.get('/auth/accounts', async (req) => {
    await assertApiNotDisabled(versions);
    const host = await hostAuth.authenticate(req);
    const query = (req.query ?? {}) as Record<string, unknown>;
    const engine = resolveAuthRequestEngine(req, query);
    assertHostEngineAssigned(host, engine);
    // Labels are usually e-mail addresses: same window as credential retrieval.
    await maybeEnforceInsecure(insecure, host, 'retrieve', req.clientIp, unattendedRequest(req));
    let boundAccountId: number | null = null;
    let boundAt: string | null = null;
    let boundReason: string | null = null;
    let binding: Record<string, unknown> = { binding_generation: null, account_switch: null };
    // Claude always; another engine when its setting is on and, for a named
    // session, every launch of that scope can switch.
    let live = await readLiveSwitch(ctx.db, engine);
    if (query.session_id !== undefined) {
      const session = await accounts.session(host.id, engine, opaqueId(query.session_id, 'session_id'));
      boundAccountId = session.accountId;
      boundAt = session.boundAt ?? session.createdAt;
      boundReason = session.boundReason ?? null;
      binding = await switches.sessionBinding(host.id, engine, session.id);
      live = engine === ENGINE_CLAUDE || (live && (await switches.liveForSession(host.id, engine, session.id)));
    }
    const view = await switches.poolView(engine, boundAccountId, undefined, boundAt, live, boundReason);
    const pace = readEnginePace(engine);
    // Claude: banked resets per account and for the pool (agents point them out; spending stays manual).
    const banked = engine === ENGINE_CLAUDE ? await hostBankedResets(ctx.db, view.accounts.map((a) => a.id), pace) : null;
    return {
      engine,
      policy: view.policy,
      bound_account_id: boundAccountId,
      ...binding,
      live_switch: live,
      accounts: view.accounts.map(({ last_selected_at: _ignored, ...a }) => {
        const cell = pace ? accountPaceCell(pace, a.id) : undefined;
        const resets = banked?.accounts.get(a.id);
        return { ...a, ...(cell ? { pace: cell } : {}), ...(resets ? { banked_resets: resets } : {}) };
      }),
      recommendation: view.recommendation,
      ...(pace ? { pace: hostPaceSummary(pace) } : {}),
      ...(banked ? { banked_resets: banked.pool } : {}),
    };
  });

  // POST /auth/sessions/switch-request — `clx accounts use` and the agent tool.
  app.post('/auth/sessions/switch-request', async (req) => {
    await assertApiNotDisabled(versions);
    const host = await hostAuth.authenticate(req);
    const payload = readPayload(req.body);
    const engine = resolveAuthRequestEngine(req, payload);
    assertHostEngineEnabled(host, engine, await readFleetEngineState(ctx.db));
    await maybeEnforceInsecure(insecure, host, 'retrieve', req.clientIp, unattendedRequest(req));
    const session = await accounts.session(host.id, engine, opaqueId(payload.session_id, 'session_id'));
    const target = payload.account_id === 'auto' ? 'auto' : accountIdFrom(payload.account_id);
    if (target === undefined) throw new ValidationError('account_id must be an account ID or "auto"', { param: 'account_id' });
    const reason = payload.reason === 'agent' ? 'agent' : 'host';
    return switches.requestSwitch({ hostId: host.id, engine, scopeId: session.scopeId, target, reason, actor: host.fqdn });
  });

  // POST /auth/sessions/pause — a session's report in a pause round: `capable`
  // (its hooks run, so it can be held), `paused`, `running`, and from the
  // wrapper that switched, `done` or `failed`.
  app.post('/auth/sessions/pause', async (req) => {
    await assertApiNotDisabled(versions);
    const host = await hostAuth.authenticate(req);
    const payload = readPayload(req.body);
    const engine = resolveAuthRequestEngine(req, payload);
    // Like a heartbeat this comes from a running session, also on a suspended
    // engine (its round must still end) and never from an operator.
    assertHostEngineAssigned(host, engine);
    await maybeEnforceInsecure(insecure, host, 'retrieve', req.clientIp, true);
    const sessionId = opaqueId(payload.session_id, 'session_id');
    const state = payload.state;
    if (state !== 'capable' && state !== 'paused' && state !== 'running' && state !== 'done' && state !== 'failed')
      throw new ValidationError('state must be capable, paused, running, done or failed', { param: 'state' });
    const round = payload.round === undefined ? undefined : opaqueId(payload.round, 'round');
    if (state !== 'capable' && round === undefined) throw new ValidationError('round is required', { param: 'round' });
    if (payload.reason !== undefined && payload.reason !== null && typeof payload.reason !== 'string')
      throw new ValidationError('reason must be a string', { param: 'reason' });
    const reason = typeof payload.reason === 'string' ? payload.reason.slice(0, 300) : null;
    const result = await switches.reportPause({ hostId: host.id, engine, sessionId, state, round, reason });
    return { ...(await sessionExtras(host.id, engine, sessionId)), ...result };
  });

  // POST /auth/sessions/switch — commit by the wrapper that performs the switch.
  app.post('/auth/sessions/switch', async (req) => {
    await assertApiNotDisabled(versions);
    const host = await hostAuth.authenticate(req);
    const payload = readPayload(req.body);
    const engine = resolveAuthRequestEngine(req, payload);
    assertHostEngineEnabled(host, engine, await readFleetEngineState(ctx.db));
    await maybeEnforceInsecure(insecure, host, 'retrieve', req.clientIp, true);
    const sessionId = opaqueId(payload.session_id, 'session_id');
    const target = accountIdFrom(payload.account_id);
    const generation = payload.binding_generation;
    if (target === undefined) throw new ValidationError('account_id is required', { param: 'account_id' });
    if (typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation < 1)
      throw new ValidationError('binding_generation must be a positive integer', { param: 'binding_generation' });
    const scopeId = opaqueId(payload.scope_id, 'scope_id');
    // A commit inside a pause round names it; the server refuses it once
    // that round is over (409 `account_switch_pause_expired`).
    const pauseRound = payload.pause_round === undefined ? undefined : opaqueId(payload.pause_round, 'pause_round');
    // Every engine answers a commit with its own credential shape (below);
    // one without a branch is refused before anything moves.
    if (!switchCommitShape(engine)) throw new ApiError('Account switching is not available for this engine', { status: 409, code: 'account_switch_unsupported_engine' });
    // The target's credentials are read before the binding moves: a commit
    // that then cannot serve them would leave the scope bound to an account
    // it has no login for. Claude and Codex get exactly this head, so its
    // proof is the one the commit checks.
    const targetId = await accounts.canonicalId(target, engine);
    const ready = await runnerValidation.resolveCanonicalPayload(engine, targetId);
    const readyAuth = ready ? runnerValidation.canonicalAuthFromPayload(ready) : null;
    const projection = switchCommitShape(engine) === 'projection';
    let targetProof: { proven: boolean; gap: ReturnType<typeof accountProof>['gap'] } | undefined;
    if (!projection && ready && readyAuth) {
      const account = await accounts.get(targetId, engine).catch(() => null);
      targetProof = accountProof(
        proofInput(account?.state ?? 'removed', ready, null, inspectCredential(readyAuth, engine)?.accessExpiresAt ?? null),
      );
    }
    // Grok and Kimi: the server renews the target before the binding moves.
    // A renewal that fails withdraws the request (409, nothing moved) instead
    // of leaving the scope bound to an account it cannot get a token for.
    const projectionOwner = projection ? (engine === ENGINE_KIMI ? createKimiAuthOwner : createGrokAuthOwner)({ db: ctx.db, keyring: ctx.keyring, runner }) : null;
    const committed = await switches.commitSwitch({
      hostId: host.id,
      engine,
      sessionId,
      scopeId,
      accountId: target,
      generation,
      credentialsReady: !!ready && !!readyAuth && (!projection || ready.verificationState === 'verified'),
      pauseRound,
      targetProof,
      ...(projectionOwner
        ? {
            prepareTarget: async () => {
              await projectionOwner.ensureFresh({ accountId: targetId, minValiditySeconds: SERVER_RENEWAL_MIN_VALIDITY_S });
            },
          }
        : {}),
    });
    if (payload.credential_write === 'unfinished')
      await switches
        .reportUnfinishedWrite(host.id, engine, scopeId, committed.account_id, committed.binding_generation)
        .catch((err) => req.log.warn({ err }, 'unfinished account switch write not recorded'));
    // A session that waits to continue a quota-failed turn learns of its new
    // account from that continuation; every other moved session gets the notice.
    const continuing = await quotaContinuationPending(ctx.db, committed.moved_addresses).catch(() => new Set<string>());
    const noticed = committed.moved_addresses.filter((address) => !continuing.has(address));
    if (noticed.length) {
      // Best effort: the switch is committed; a failed notice must not undo it.
      try {
        // The view of the new binding says whether that account is drained on
        // purpose; without it the notice still goes out, just without that clause.
        const view = await switches.poolView(engine, committed.account_id).catch((err) => {
          req.log.warn({ err }, 'account switch notice: pool view failed');
          return null;
        });
        const pool = view?.accounts ?? (await switches.pool(engine));
        // A launch that restarted its backend for the switch says so (phase 2 adapters).
        let mode: 'live' | 'restart' | 'in_place' = payload.switch_mode === 'restart' ? 'restart' : 'live';
        // Kimi restarts only for a login with another device id, OAuth host or
        // base URL; between two logins that share them it swaps the file in place.
        if (engine === ENGINE_KIMI && mode === 'restart' && ready && committed.previous_account_id) {
          const from = await runnerValidation.resolveCanonicalPayload(engine, await accounts.canonicalId(committed.previous_account_id, engine));
          if (kimiSwitchInPlace(from ? runnerValidation.canonicalAuthFromPayload(from) : null, runnerValidation.canonicalAuthFromPayload(ready))) mode = 'in_place';
        }
        const content = accountSwitchNoticeContent(
          engine,
          pool.find((a) => a.id === committed.previous_account_id),
          pool.find((a) => a.id === committed.account_id),
          committed.reason,
          mode,
          view?.recommendation.action === 'continue' ? (view.recommendation.drain_target_percent ?? null) : null,
        );
        const noticeId = quotaNoticeId(`account-switch:${host.id}:${engine}:${opaqueId(payload.scope_id, 'scope_id')}:${committed.binding_generation}`);
        await new AgentMessagingService(ctx.db, ctx.env, ctx.keyring).noticeAddresses(noticed, content, noticeId);
      } catch (err) {
        req.log.warn({ err }, 'account switch notice failed');
      }
    }
    const account = await accounts.get(committed.account_id, engine);
    const binding = {
      account_id: committed.account_id,
      account_label: account.label,
      account_email: account.providerEmail ?? (account.label.includes('@') ? account.label : null),
      adoption_report: true,
      modes_restate: true,
      session_id: sessionId,
      binding_generation: committed.binding_generation,
      previous_account_id: committed.previous_account_id,
      replayed: committed.replayed,
    };
    if (projectionOwner) {
      // Grok and Kimi: the server is the single refresher. The switching
      // launch gets the target's access-only projection, exactly what its
      // acquire would have served, never the refresh credential. It is read
      // as the session now bound to the account (lease and attached stream
      // are checked); the token was renewed before the binding moved.
      const snapshot = await projectionOwner.ensureFresh({
        accountId: committed.account_id,
        sourceHostId: host.id,
        sessionId,
      });
      return {
        ...binding,
        access_expires_at: snapshot.expires_at,
        auth: snapshot.auth,
        canonical_digest: snapshot.digest,
        canonical_last_refresh: snapshot.last_refresh,
        canonical_generation: snapshot.canonical_generation,
        access_token_digest: snapshot.access_token_digest,
        verification_state: 'verified',
        refresh_state: snapshot.refresh_state,
        ...(await readQuotaControls(ctx, host.vip === 1, engine, committed.account_id)),
      };
    }
    // Claude and Codex: the host owns the refresh, so it gets the full head:
    // the one whose proof the commit checked (a replay reads it again).
    const row = !committed.replayed && ready && committed.account_id === targetId ? ready : await runnerValidation.resolveCanonicalPayload(engine, committed.account_id);
    const auth = row === ready ? readyAuth : row ? runnerValidation.canonicalAuthFromPayload(row) : null;
    if (!row || !auth) throw new ServiceUnavailableError('Selected account is unavailable', 'account_unavailable');
    return {
      ...binding,
      auth,
      canonical_digest: row.sha256,
      canonical_last_refresh: row.lastRefresh,
      verification_state: row.verificationState,
      ...(await readQuotaControls(ctx, host.vip === 1, engine, committed.account_id)),
    };
  });

  // DELETE /auth — host uninstall.
  app.delete('/auth', { config: { ownerResponse: 'committed-action' } }, async (req) => {
    const host = await hostAuth.authenticate(req);
    const query = req.query as { force?: string; engine?: string };
    const force = query.force === '1';
    const explicitEngine = typeof query.engine === 'string' && query.engine.trim() !== '';
    const owner = ownerRuntimeFor(ctx.db);
    if (owner) {
      const requested = explicitEngine ? query.engine!.trim().toLowerCase() : undefined;
      if (requested && !isEngine(requested))
        throw new ValidationError('engine must be "codex", "claude", "grok" or "kimi"', { param: 'engine' });
      return uninstallOwnedHost(owner, host, requested as Engine | undefined, force);
    }
    if (explicitEngine) {
      const engine = query.engine!.trim().toLowerCase();
      if (!isEngine(engine)) {
        throw new ValidationError('engine must be "codex", "claude", "grok" or "kimi"', { param: 'engine' });
      }
      // Uninstalling a suspended engine is cleanup, not use: host check only.
      assertHostEngineAssigned(host, engine);
      const remaining = hostEnginesList(host.engines).filter((item) => item !== engine);
      if (remaining.length > 0) {
        const now = nowIso();
        await ctx.db.transaction(async (tx) => {
          await suspendAgentMessagingRuntimeLocked(tx, host.id, 'engine_disabled', [engine]);
          await persistAuditLog(tx, {
            hostId: host.id,
            action: 'host.engine.delete',
            details: JSON.stringify({ fqdn: host.fqdn, engine, initiator: 'host_api', force }),
            createdAt: now,
          });
          await tx
            .delete(hostAuthDigests)
            .where(and(eq(hostAuthDigests.hostId, host.id), eq(hostAuthDigests.engine, engine)));
          await tx
            .delete(hostAuthStates)
            .where(and(eq(hostAuthStates.hostId, host.id), eq(hostAuthStates.engine, engine)));
          // A pending installer embeds the shared host API key. Revoke any
          // installer for the removed engine so an old one-time URL cannot be
          // used after that engine has been uninstalled.
          await tx
            .delete(installTokens)
            .where(and(eq(installTokens.hostId, host.id), eq(installTokens.engine, engine)));
          await tx
            .update(hostsTable)
            .set({
              engines: remaining.join(','),
              ...(engine === ENGINE_KIMI ? { kimiAuthDigest: null, kimiLastRefresh: null, kimiClientVersion: null, kimiClientVersionOverride: null, kimiWrapperVersion: null, kimiModelOverride: null, kimiReasoningEffortOverride: null } : engine === ENGINE_GROK
                ? {
                    grokAuthDigest: null,
                    grokLastRefresh: null,
                    grokClientVersion: null,
                    grokClientVersionOverride: null,
                    grokWrapperVersion: null,
                    grokModelOverride: null,
                    grokReasoningEffortOverride: null,
                  }
                : engine === ENGINE_CLAUDE
                  ? {
                      claudeAuthDigest: null,
                      claudeLastRefresh: null,
                      claudeClientVersion: null,
                      claudeClientVersionOverride: null,
                      claudeWrapperVersion: null,
                      claudeModelOverride: null,
                      claudeReasoningEffortOverride: null,
                    }
                  : {
                      authDigest: null,
                      lastRefresh: null,
                      clientVersion: null,
                      clientVersionOverride: null,
                      wrapperVersion: null,
                      lanePreference: null,
                      modelOverride: null,
                      reasoningEffortOverride: null,
                    }),
              updatedAt: now,
            })
            .where(eq(hostsTable.id, host.id));
        });
        wsPublisher.publish('host.updated', { id: host.id, fqdn: host.fqdn, engine });
        return { deleted_engine: engine, remaining_engines: remaining };
      }
    }

    // Legacy requests without `engine` (and an explicit uninstall of the last
    // enabled engine) retain the whole-host de-registration behaviour.
    await ctx.db.transaction(async (tx) => {
      await suspendAgentMessagingRuntimeLocked(tx, host.id, 'host_inactive');
      // Keep the audit row independent of host FK policy: the host identity is
      // preserved in details while the nullable FK is deliberately unset.
      await persistAuditLog(tx, {
        hostId: null,
        action: 'host.delete',
        details: JSON.stringify({ host_id: host.id, fqdn: host.fqdn, initiator: 'host_api', force }),
        createdAt: nowIso(),
      });
      await tx.delete(installTokens).where(eq(installTokens.hostId, host.id));
      await tx.delete(hostAuthDigests).where(eq(hostAuthDigests.hostId, host.id));
      await tx.delete(hostAuthStates).where(eq(hostAuthStates.hostId, host.id));
      await tx.delete(hostsTable).where(eq(hostsTable.id, host.id));
    });
    wsPublisher.publish('host.deleted', { id: host.id, fqdn: host.fqdn });
    return { deleted: host.fqdn };
  });

  // POST /sync/status — periodic check-in.
  app.post('/sync/status', async (req) => {
    await assertApiNotDisabled(versions);
    const host = await hostAuth.authenticate(req);
    const payload = readPayload(req.body);
    const engine = resolveAuthRequestEngine(req, payload);
    assertHostEngineEnabled(host, engine, await readFleetEngineState(ctx.db));
    const includeAuth = normalizeBoolean(payload.include_auth) !== false;
    const enforced = await maybeEnforceInsecure(
      insecure,
      host,
      includeAuth ? 'retrieve' : null,
      req.clientIp,
      unattendedRequest(req),
    );
    const projectedVersions = requestVersions(req, enforced);

    const userInput = extractHostUserInput(payload);
    const users = await syncService.recordHostUser(enforced.id, userInput.username, userInput.hostname);
    const out = await syncService.collect({ host: enforced, engine, bootstrap: false, users });
    out.versions = await projectedVersions(engine);

    if (includeAuth) {
      const authResult = await handleRetrieve(
        app,
        ctx,
        enforced,
        payload,
        engine,
        runnerValidation,
        projectedVersions,
        authStore,
      );
      out.auth = authResult;
      const authStatus = ((authResult as { status?: string }).status ?? '').toLowerCase();
      if (authStatus !== 'valid') {
        out.reasons.push(`auth_${authStatus !== '' ? authStatus : 'unknown'}`);
      }
    }
    out.reasons = uniqueNonEmpty(out.reasons);
    out.status = out.reasons.length === 0 ? 'ok' : 'update';
    return out;
  });

  // POST /claude/usage/report — clx's fleet-owned statusLine command pushes
  // what Claude Code's own `rate_limits` payload just reported. This route
  // never pulls: the only server read of Claude usage is the idle account
  // after a reset (`claude-usage-read.ts`), never triggered from here. A report
  // with no usable window is accepted (200) but stored nowhere.
  app.post('/claude/usage/report', async (req) => {
    await assertApiNotDisabled(versions);
    const host = await hostAuth.authenticate(req);
    assertHostEngineEnabled(host, ENGINE_CLAUDE, await readFleetEngineState(ctx.db));
    // A reading steers the account pool, so it is held to the same window as
    // the credentials it describes. Unattended: a closed window refuses the
    // report and never opens an approval request for a statusline render.
    await maybeEnforceInsecure(insecure, host, 'retrieve', req.clientIp, true);
    const payload = readPayload(req.body);
    const sessionId = payload.session_id === undefined ? undefined : opaqueId(payload.session_id, 'session_id');
    let claimed = accountIdFrom(payload.account_id);
    const now = Date.now();
    const fiveHour = reportedClaudeWindow(payload.five_hour, CLAUDE_SHORT_WINDOW_MS, now);
    const sevenDay = reportedClaudeWindow(payload.seven_day, CLAUDE_WEEKLY_WINDOW_MS, now);
    if (!fiveHour && !sevenDay) {
      const sent = payload.five_hour !== undefined || payload.seven_day !== undefined;
      return sent ? { status: 'ignored', reason: 'no_current_window' } : { status: 'ignored' };
    }
    if (claimed !== undefined) claimed = await accounts.canonicalId(claimed, ENGINE_CLAUDE);
    const target = await switches.usageReportAccount(
      host.id,
      ENGINE_CLAUDE,
      { sessionId, accountId: claimed, short_resets_at: fiveHour?.resetsAt ?? null, weekly_resets_at: sevenDay?.resetsAt ?? null },
      now,
    );
    if ('ignored' in target) return { status: 'ignored', reason: target.ignored };
    const accountId = target.accountId;
    const svc = new ClaudeUsageService(ctx.db, accountId);
    const previous = await svc.latest();
    const row = await svc.store({
      accountId,
      hostId: host.id,
      source: typeof payload.source === 'string' ? payload.source : null,
      fiveHourUsedPercent: fiveHour?.usedPercent ?? null,
      fiveHourResetsAt: fiveHour?.resetsAt ?? null,
      sevenDayUsedPercent: sevenDay?.usedPercent ?? null,
      sevenDayResetsAt: sevenDay?.resetsAt ?? null,
    });
    // A reading of a new window ends the account's exhaustion marker; the same
    // or a lower figure of the old one never does.
    const renewed =
      row && accountId !== undefined
        ? await reconcileQuotaExhaustion(ctx.db, ENGINE_CLAUDE, accountId, {
            short_resets_at: row.fiveHourResetsAt ?? null,
            long_resets_at: row.sevenDayResetsAt ?? null,
          }).catch((err) => {
            app.log.warn({ err }, 'quota exhaustion marker not reconciled');
            return false;
          })
        : false;
    if (renewed) void switches.evaluate(ENGINE_CLAUDE).catch((err) => app.log.warn({ err }, 'account policy evaluation failed'));
    // An off-schedule reset (a spent banked reset, a provider's free reset): the stored
    // figure fell far while the previous reading's reset was still ahead.
    if (row && previous && row.id !== previous.id && accountId !== undefined) {
      const reading = (r: typeof row) => ({
        at: r.fetchedAt,
        short: { used: r.fiveHourUsedPercent ?? null, resetsAt: r.fiveHourResetsAt ?? null },
        long: { used: r.sevenDayUsedPercent ?? null, resetsAt: r.sevenDayResetsAt ?? null },
      });
      await noteEarlyReset(ctx.db, ENGINE_CLAUDE, accountId, reading(previous), reading(row)).catch((err) => {
        app.log.warn({ err }, 'early reset not recorded');
        return null;
      });
    }
    if (row && row.id !== previous?.id) {
      wsPublisher.publish('claude.usage.updated', { fetched_at: row.fetchedAt });
      // A fresh reading may move a scope under the automatic policy.
      void switches.evaluate(ENGINE_CLAUDE).catch((err) => app.log.warn({ err }, 'account policy evaluation failed'));
    }
    if (!row) return { status: 'ignored' };
    // The pool's pace for the statusline: the cached token, lagging one report at most.
    const pace = readEnginePace(ENGINE_CLAUDE);
    return pace ? { status: 'ok', pace: statuslinePace(pace) } : { status: 'ok' };
  });

  // POST /claude/banked-resets/report — clx reads Claude's banked usage-limit
  // resets (the `cedar_ember` block of the OAuth usage answer) with the host's
  // own login during a session and files them here. The wrapper replaces every
  // grant id by its sha256 before it sends; the route stores no raw id either
  // (`banked-resets/claude.ts`). Same gates and attribution as the usage report.
  app.post('/claude/banked-resets/report', async (req) => {
    await assertApiNotDisabled(versions);
    const host = await hostAuth.authenticate(req);
    assertHostEngineEnabled(host, ENGINE_CLAUDE, await readFleetEngineState(ctx.db));
    await maybeEnforceInsecure(insecure, host, 'retrieve', req.clientIp, true);
    const payload = readPayload(req.body);
    const sessionId = payload.session_id === undefined ? undefined : opaqueId(payload.session_id, 'session_id');
    let claimed = accountIdFrom(payload.account_id);
    const status = parseCedarEmber(payload.cedar_ember);
    if (!status) return { status: 'ignored', reason: 'no_block' };
    if (status.complete === false) return { status: 'ignored', reason: 'incomplete_grants' };
    if (claimed !== undefined) claimed = await accounts.canonicalId(claimed, ENGINE_CLAUDE);
    const now = Date.now();
    // Legacy wrappers name no observation time. New ones send the start of their
    // ten-second provider read. Never advance an account's checkpoint into the future.
    const observed = payload.observed_at === undefined ? now :
      typeof payload.observed_at === 'string' ? parseRfc3339Millis(payload.observed_at) : null;
    if (observed === null || observed > now + 5 * 60_000) return { status: 'ignored', reason: 'invalid_observed_at' };
    if (observed < now - 3_600_000) return { status: 'ignored', reason: 'stale_observation' };
    const target = await switches.usageReportAccount(
      host.id,
      ENGINE_CLAUDE,
      { sessionId, accountId: claimed, short_resets_at: null, weekly_resets_at: status.weeklyResetsAt },
      now,
    );
    if ('ignored' in target) return { status: 'ignored', reason: target.ignored };
    if (target.accountId === undefined) return { status: 'ignored', reason: 'account_required' };
    const result = await applyBankedResetReading(ctx.db, {
      accountId: target.accountId,
      engine: ENGINE_CLAUDE,
      status,
      source: 'host',
      hostId: host.id,
      at: Math.min(now, observed),
    });
    if (result.stale) return { status: 'ignored', reason: 'stale_observation' };
    if (result.changed) wsPublisher.publish('accounts.updated', { engine: ENGINE_CLAUDE, reason: 'banked_resets' });
    return { status: 'ok', eligible: status.eligible, grants: status.grants.length };
  });

  // POST /sync/bootstrap — full first-run sync.
  app.post('/sync/bootstrap', async (req) => {
    await assertApiNotDisabled(versions);
    const host = await hostAuth.authenticate(req);
    const payload = readPayload(req.body);
    const engine = resolveAuthRequestEngine(req, payload);
    assertHostEngineEnabled(host, engine, await readFleetEngineState(ctx.db));
    await enforceAccountSession(accounts, host.id, engine, payload);
    const includeAuth = normalizeBoolean(payload.include_auth) !== false;
    // `include_content:false` is the communicator warm-cache launch: the local
    // owner already holds current content (kept fresh by pushed invalidations),
    // so the launch asks only for the auth/host/version blocks it needs before
    // exec. No content renderer runs, so no MCP token is minted and no content
    // log is written; the response omits every content key rather than sending
    // empty ones, which a wrapper could otherwise mistake for a deletion.
    const includeContent = normalizeBoolean(payload.include_content) !== false;
    const enforced = await maybeEnforceInsecure(
      insecure,
      host,
      includeAuth ? 'retrieve' : null,
      req.clientIp,
      unattendedRequest(req),
    );
    // This request's collect/envelope/auth reads share one refresh and artifact
    // projection. Auth mutations below invalidate it before reading again.
    const projectedVersions = requestVersions(req, enforced, true);

    const userInput = extractHostUserInput(payload);
    const users = await syncService.recordHostUser(enforced.id, userInput.username, userInput.hostname);
    const out = await syncService.collect({
      host: enforced,
      engine,
      bootstrap: true,
      users,
      versionSnapshot: await projectedVersions.summary(engine),
    });
    out.versions = await projectedVersions(engine);

    if (includeAuth) {
      const authResult = await handleBootstrapAuth(
        app,
        ctx,
        enforced,
        payload,
        engine,
        runnerValidation,
        authStore,
        projectedVersions,
      );
      // Same pool extras as POST /auth: a launch usually reuses this answer
      // after its account lease, so the card and picker read the pool here.
      out.auth = await withPoolExtras(authResult, enforced.id, engine, payload.session_id);
      const status = ((authResult as { status?: string }).status ?? '').toLowerCase();
      if (status !== 'valid') {
        out.reasons.push(`auth_${status !== '' ? status : 'unknown'}`);
      }
      if (status === 'updated') out.reasons.push('auth_stored');
    }

    if (!includeContent) {
      out.content = 'omitted';
      out.reasons = uniqueNonEmpty(out.reasons);
      out.status = out.reasons.length === 0 ? 'ok' : 'update';
      return out;
    }

    // Inline the agents + client-config bodies so the wrapper's bundle path can
    // refresh them in the same round-trip. The wrapper sends the local file
    // digests as `agents`/`config`; the services return `status: 'unchanged'`
    // when they match (no `content` field), and `status: 'updated'` with the
    // full body otherwise — `resourceContent()` on the wrapper unwraps either.
    const agentsDigest = typeof payload.agents === 'string' ? (payload.agents as string) : null;
    const configDigest = typeof payload.config === 'string' ? (payload.config as string) : null;
    out.agents = await agentsService.retrieve(agentsDigest, enforced, engine);
    out.memory_routing = (out.agents as Record<string, unknown>).memory_routing;
    const configHost = hostWithCallerWrapper(enforced, engine, req.headers['x-wrapper-version']);
    out.config = await agentsService.retrieveConfig(configDigest, configHost, engine, {
      home: typeof payload.home === 'string' ? payload.home : null,
      username: typeof payload.username === 'string' ? payload.username : null,
    });
    const managedMcpEnabled = (out.memory_routing as { enabled?: boolean } | undefined)?.enabled === true;
    if (engine === ENGINE_CODEX && payload.codex_skill_entries === true) {
      out.codex_skills = managedMcpEnabled
        ? await skillsService.codexEntries(enforced, readSkillDigests(payload))
        : [];
    }

    // Claude-native collections (subagents / commands / output-styles). Only
    // ever bundled for Claude hosts; the wrapper sends per-item digests under
    // `artifacts` so unchanged items come back without content. Returns the
    // COMPLETE live set so the wrapper can reconcile deletions against its
    // on-disk manifest. Older/codex hosts simply never see this block.
    if (engine === ENGINE_CLAUDE) {
      out.claude_artifacts = await claudeArtifactsService.bundle(
        enforced,
        engine,
        readArtifactDigests(payload),
      );
      out.claude_settings = await agentsService.retrieveClaudeSettings(configHost, {
        home: typeof payload.home === 'string' ? payload.home : null,
        username: typeof payload.username === 'string' ? payload.username : null,
      });
      // The memory-routing flag is the resolved managed-MCP availability gate,
      // returned even without an agents document. Reuse it so Skill guidance and
      // delivery cannot disagree. An explicit empty set retires only previously
      // fleet-owned native copies; omitted/disabled MCP keeps the native fallback.
      out.claude_skills = managedMcpEnabled
        ? []
        : await skillsService.bundle(enforced, engine, readSkillDigests(payload));
    }
    // Grok Build loads the same SKILL.md layout natively from ~/.grok/skills, so
    // it receives the identical complete live set instead of relying on MCP alone.
    if (engine === ENGINE_GROK) {
      out.grok_skills = await skillsService.bundle(enforced, engine, readSkillDigests(payload));
    }
if (engine === ENGINE_KIMI) {
      out.kimi_skills = await skillsService.bundle(enforced, engine, readSkillDigests(payload));
    }

    // Fleet-wide managed-sync activity for the cdx/clx boot-screen activity
    // block. The response key remains `sessions` for compatibility; wrappers
    // label the counters as recent hosts / UTC syncs rather than launches.
    out.sessions = await sessionsService.fleetCounts();

    out.reasons = uniqueNonEmpty(out.reasons);
    out.status = out.reasons.length === 0 ? 'ok' : 'update';
    return out;
  });
}

/**
 * Reads the wrapper's on-disk artifact digest map from a bootstrap payload.
 * Tolerant of kind-key spelling (`agents`/`subagent`/…) via normalizeKind; any
 * unrecognized key is skipped. Shape: `{ <kind>: { <slug>: <sha256> } }`.
 */
/**
 * Per-slug skill digests the wrapper sends so the server can omit `content` for
 * unchanged skills. Deliberately separate from readArtifactDigests: skills are
 * NOT an artifact kind (normalizeKind('skill') throws), so routing them through
 * that path would silently drop them and break If-None-Match. Accepts either a
 * top-level `skills` map or `artifacts.skill`.
 */
function readSkillDigests(payload: Record<string, unknown>): Record<string, string> {
  const artifacts = payload['artifacts'];
  const fromArtifacts =
    artifacts && typeof artifacts === 'object' && !Array.isArray(artifacts)
      ? (artifacts as Record<string, unknown>)['skill']
      : undefined;
  const raw = payload['skills'] ?? fromArtifacts;
  const out: Record<string, string> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [slug, sha] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof sha === 'string') out[slug] = sha;
  }
  return out;
}

function readArtifactDigests(payload: Record<string, unknown>): ArtifactDigestMap {
  const raw = payload['artifacts'];
  const out: ArtifactDigestMap = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [rawKind, value] of Object.entries(raw as Record<string, unknown>)) {
    let kind;
    try {
      kind = normalizeKind(rawKind);
    } catch {
      continue;
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const map: Record<string, string> = {};
    for (const [slug, sha] of Object.entries(value as Record<string, unknown>)) {
      if (typeof sha === 'string') map[slug] = sha;
    }
    out[kind] = map;
  }
  return out;
}

// ───────────────────────────────────────────────────────────────────────────
// /auth retrieve / store
// ───────────────────────────────────────────────────────────────────────────

type RequestVersionProjector = {
  (engine: Engine): Promise<VersionSnapshot>;
  summary(engine: Engine): Promise<VersionSnapshot>;
  invalidate(): void;
};

async function handleRetrieve(
  app: FastifyInstance,
  ctx: RouteContext,
  host: Host,
  payload: Record<string, unknown>,
  engine: Engine,
  runnerValidation: ReturnType<typeof createRunnerValidationService>,
  projectVersions: RequestVersionProjector,
  authStore: ReturnType<typeof createCanonicalAuthStoreService>,
): Promise<Record<string, unknown>> {
  if (payload.rejected_canonical !== undefined) {
    // Settle the report first, so this very answer (and the lease picker
    // behind it) already treats a failed head as failed.
    const report = parseHostLoginRejection(payload.rejected_canonical, engine);
    const outcome = await authStore.recordHostLoginRejection({ ...report, engine, hostId: host.id, hostFqdn: host.fqdn });
    if (outcome.result === 'applied') {
      app.log.warn(
        { host_id: host.id, account_id: outcome.accountId, payload_id: outcome.payloadId },
        'host reported that the provider rejected the refresh of a canonical Claude login',
      );
      await new AccountSwitchService(ctx.db, ctx.keyring)
        .evaluate(engine)
        .catch((err) => app.log.warn({ err }, 'account policy evaluation failed'));
    } else {
      app.log.debug({ host_id: host.id, result: outcome.result, detail: outcome.detail }, 'rejected-canonical report not applied');
    }
    const { rejected_canonical: _report, ...rest } = payload;
    const answer = await handleRetrieve(app, ctx, host, rest, engine, runnerValidation, projectVersions, authStore);
    return { ...answer, rejected_canonical_result: outcome.result };
  }
  if (engine === ENGINE_GROK) {
    if (payload.metadata_only === true) {
      // Startup must reach account selection even when the old/default head
      // needs login. Doctor must never spend a rotating refresh credential.
      const row = await runnerValidation.resolveCanonicalPayload(engine, accountIdFrom(payload.account_id));
      const snapshot = row ? runnerValidation.validateCanonicalPayload(row) : null;
      const base = await buildRetrieveBaseResponse(ctx, host, payload, engine, projectVersions, row?.accountId ?? accountIdFrom(payload.account_id));
      return {
        ...base,
        account_pool: true,
        metadata_only: true,
        status: snapshot ? 'available' : 'missing',
        verification_state: row?.verificationState ?? 'unknown',
        canonical_generation: row?.generation ?? null,
        canonical_last_refresh: snapshot?.last_refresh ?? null,
        ...(snapshot ? grokProjectionMetadata(snapshot.auth) : {}),
        // status/verification_state describe one head; a launch leases from the
        // pool, so status also needs to know whether any account is leasable.
        pool_verified_accounts: await new ProviderAccountsService(ctx.db, ctx.keyring).countLeasable(engine),
        usage: { supported: false },
      };
    }
    const refresh = payload.refresh_if_generation;
    if (refresh !== undefined && (!Number.isSafeInteger(refresh) || Number(refresh) < 0))
      throw new ValidationError('refresh_if_generation must be a non-negative integer', {
        param: 'refresh_if_generation',
      });
    const snapshot = await createGrokAuthOwner({
      db: ctx.db,
      keyring: ctx.keyring,
      runner: createRunnerClient({ env: ctx.env }),
    }).ensureFresh({
      accountId: accountIdFrom(payload.account_id),
      sourceHostId: host.id,
      sessionId: typeof payload.session_id === 'string' ? payload.session_id : undefined,
      refreshIfGeneration: refresh === undefined ? undefined : Number(refresh),
    });
    projectVersions.invalidate();
    const base = await buildRetrieveBaseResponse(ctx, host, payload, engine, projectVersions, snapshot.row.accountId ?? undefined);
    await touchHostAuthState(ctx.db, host.id, snapshot.row.id, snapshot.digest, engine);
    await touchHostAuthFields(ctx.db, host.id, snapshot.last_refresh, snapshot.digest, engine);
    return {
      ...base,
      account_pool: true,
      account_id: snapshot.row.accountId,
      canonical_digest: snapshot.digest,
      canonical_last_refresh: snapshot.last_refresh,
      canonical_generation: snapshot.canonical_generation,
      ...grokProjectionMetadata(snapshot.auth),
      verification_state: 'verified',
      refresh_state: snapshot.refresh_state,
      status: extractDigest(payload, false) === snapshot.digest ? 'valid' : 'outdated',
      auth: snapshot.auth,
      usage: {
        supported: false,
        short_used_percent: null,
        short_resets_at: null,
        weekly_used_percent: null,
        weekly_resets_at: null,
      },
    };
  }
if (engine === ENGINE_KIMI) {
    if (payload.metadata_only === true) {
      // Startup must reach account selection even when the old/default head
      // needs login. Doctor must never spend a rotating refresh credential.
      const row = await runnerValidation.resolveCanonicalPayload(engine, accountIdFrom(payload.account_id));
      const snapshot = row ? runnerValidation.validateCanonicalPayload(row) : null;
      const base = await buildRetrieveBaseResponse(ctx, host, payload, engine, projectVersions, row?.accountId ?? accountIdFrom(payload.account_id));
      return {
        ...base,
        account_pool: true,
        metadata_only: true,
        status: snapshot ? 'available' : 'missing',
        verification_state: row?.verificationState ?? 'unknown',
        canonical_generation: row?.generation ?? null,
        canonical_last_refresh: snapshot?.last_refresh ?? null,
        ...(snapshot ? kimiProjectionMetadata(snapshot.auth) : {}),
        // status/verification_state describe one head; a launch leases from the
        // pool, so status also needs to know whether any account is leasable.
        pool_verified_accounts: await new ProviderAccountsService(ctx.db, ctx.keyring).countLeasable(engine),
        usage: row?.accountId ? await readKimiUsage(ctx.db, row.accountId) : { supported: false },
      };
    }
    const refresh = payload.refresh_if_generation;
    if (refresh !== undefined && (!Number.isSafeInteger(refresh) || Number(refresh) < 0))
      throw new ValidationError('refresh_if_generation must be a non-negative integer', {
        param: 'refresh_if_generation',
      });
    const snapshot = await createKimiAuthOwner({
      db: ctx.db,
      keyring: ctx.keyring,
      runner: createRunnerClient({ env: ctx.env }),
    }).ensureFresh({
      accountId: accountIdFrom(payload.account_id),
      sourceHostId: host.id,
      sessionId: typeof payload.session_id === 'string' ? payload.session_id : undefined,
      refreshIfGeneration: refresh === undefined ? undefined : Number(refresh),
    });
    projectVersions.invalidate();
    const base = await buildRetrieveBaseResponse(ctx, host, payload, engine, projectVersions, snapshot.row.accountId ?? undefined);
    await touchHostAuthState(ctx.db, host.id, snapshot.row.id, snapshot.digest, engine);
    await touchHostAuthFields(ctx.db, host.id, snapshot.last_refresh, snapshot.digest, engine);
    return {
      ...base,
      account_pool: true,
      account_id: snapshot.row.accountId,
      canonical_digest: snapshot.digest,
      canonical_last_refresh: snapshot.last_refresh,
      canonical_generation: snapshot.canonical_generation,
      access_token_digest: snapshot.access_token_digest, expires_at: snapshot.expires_at,
      verification_state: 'verified',
      refresh_state: snapshot.refresh_state,
      status: extractDigest(payload, false) === snapshot.digest ? 'valid' : 'outdated',
      auth: snapshot.auth,
      usage: await readKimiUsage(ctx.db, snapshot.row.accountId!),
    };
  }
  const providedDigest = extractDigest(payload, false);
  const incomingLast =
    typeof payload.last_refresh === 'string' && payload.last_refresh.trim() !== ''
      ? payload.last_refresh.trim()
      : null;
  if (incomingLast) assertReasonableLastRefresh(incomingLast, 'last_refresh');

  const accountId = accountIdFrom(payload.account_id);
  const canonicalRow = await runnerValidation.resolveCanonicalPayload(engine, accountId);
  const validated = runnerValidation.validateCanonicalPayload(canonicalRow);
  const canonicalDigest = validated?.digest ?? null;
  const canonicalLast = validated?.last_refresh ?? null;
  const canonicalAuth = canonicalRow ? runnerValidation.canonicalAuthFromPayload(canonicalRow) : null;

  // Bump api_calls. Atomic SQL increment — avoids lost updates from concurrent
  // requests reading the same stale `host.apiCalls` snapshot.
  const apiCalls = await recordAuthCall(ctx.db, host);

  const versions = await projectVersions(engine);
  const quota = await readQuotaControls(
    ctx,
    host.vip === 1,
    engine,
    accountId ?? canonicalRow?.accountId ?? undefined,
  );
  const baseResponse: Record<string, unknown> = {
    account_pool: true,
    account_id: accountId ?? canonicalRow?.accountId ?? undefined,
    canonical_last_refresh: canonicalLast,
    canonical_digest: canonicalDigest,
    canonical_generation: canonicalRow?.generation ?? undefined,
    host: buildHostPayload(host, await readFleetEngineState(ctx.db)),
    api_calls: apiCalls,
    versions,
    ...quota,
    cdx_silent: versions.cdx_silent,
    engine,
  };
  Object.assign(baseResponse, await readAuthQuotaSnapshots(
    ctx, host, engine, accountId ?? canonicalRow?.accountId ?? undefined, quota.quota_unlimited,
  ));

  if (!canonicalRow || !canonicalDigest) {
    return {
      ...baseResponse,
      status: 'missing',
      action: 'store',
    };
  }
  if (!canonicalAuth) {
    baseResponse.verification_state = canonicalRow.verificationState === 'failed' ? 'failed' : 'unknown';
    if (canonicalRow.verificationReason) {
      baseResponse.verification_reason = canonicalRow.verificationReason;
    }
    return { ...baseResponse, status: 'outdated' };
  }

  // Launch-gate state: host startup must not wait on the runner. The background
  // auth-verification worker keeps canonical payloads fresh; retrieve serves the
  // latest stored verdict and only refuses on a known provider-side failure.
  let servedAuth = canonicalAuth!;
  let servedDigest = canonicalDigest;
  let servedLast = canonicalLast!;
  {
    const ttlSeconds = Number(ctx.env.AUTH_RUNNER_VERIFY_TTL_SECONDS ?? 900);
    const verdict = authStore.servedVerificationSnapshot({
      engine,
      hostId: host.id,
      row: {
        id: canonicalRow.id,
        verificationState: canonicalRow.verificationState,
        verificationCheckedAt: canonicalRow.verificationCheckedAt,
        verificationReason: canonicalRow.verificationReason,
      },
      auth: canonicalAuth!,
      digest: canonicalDigest,
      lastRefresh: canonicalLast!,
      ttlSeconds,
    });
    baseResponse.verification_state = verdict.state;
    if (verdict.reason) baseResponse.verification_reason = verdict.reason;
    if (verdict.state !== 'verified') {
      // Pending, unknown, and failed rows are quarantine. Surface their
      // verdict for diagnostics, but never distribute their credential bytes.
      return { ...baseResponse, status: 'outdated' };
    }
    servedAuth = verdict.auth;
    servedDigest = verdict.digest;
    servedLast = verdict.lastRefresh;
    // Keep the advertised canonical metadata consistent with a refreshed blob.
    baseResponse.canonical_digest = servedDigest;
    baseResponse.canonical_last_refresh = servedLast;
  }

  const matchesCanonical = providedDigest && servedDigest && providedDigest === servedDigest;

  if (matchesCanonical) {
    await touchHostAuthState(ctx.db, host.id, canonicalRow.id, servedDigest, engine);
    await touchHostAuthFields(ctx.db, host.id, servedLast, servedDigest, engine);
    return { ...baseResponse, status: 'valid' };
  }
  // The presented login is one the server already holds for another account:
  // the scope was moved and its credentials file was not (a switch whose write
  // never happened). There is nothing to upload, and refresh times of two
  // different accounts say nothing about each other, so the bound account's
  // head is served whatever the local timestamp is.
  const boundAccountId = accountId ?? canonicalRow.accountId ?? undefined;
  const presentedAccountId =
    providedDigest && boundAccountId !== undefined
      ? await new ProviderAccountsService(ctx.db, ctx.keyring).accountOfDigest(engine, providedDigest)
      : undefined;
  if (presentedAccountId !== undefined && presentedAccountId !== boundAccountId) {
    return { ...baseResponse, status: 'outdated', auth: servedAuth, presented_account_id: presentedAccountId };
  }
  if (compareOptionalAuthStamps(incomingLast, servedLast) >= 0) {
    // No canonical blob was served: this host explicitly reported a distinct
    // same/newer local generation that still needs to pass the store gate.
    // Preserve that presented state for admin drift reporting instead of
    // falsely marking the host synchronized before the upload succeeds.
    if (providedDigest && incomingLast) {
      await touchHostAuthFields(ctx.db, host.id, incomingLast, providedDigest, engine);
    }
    return { ...baseResponse, status: 'upload_required', action: 'store' };
  }
  // Otherwise, host is outdated — serve the (verified) canonical auth.
  await touchHostAuthState(ctx.db, host.id, canonicalRow.id, servedDigest, engine);
  await touchHostAuthFields(ctx.db, host.id, servedLast, servedDigest, engine);
  return {
    ...baseResponse,
    status: 'outdated',
    auth: servedAuth,
  };
}

async function buildRetrieveBaseResponse(
  ctx: RouteContext,
  host: Host,
  payload: Record<string, unknown>,
  engine: Engine,
  projectVersions: RequestVersionProjector,
  accountId = accountIdFrom(payload.account_id),
): Promise<Record<string, unknown>> {
  // Atomic SQL increment — avoids lost updates from concurrent requests
  // reading the same stale `host.apiCalls` snapshot.
  const apiCalls = await recordAuthCall(ctx.db, host);

  const versions = await projectVersions(engine);
  const quota = await readQuotaControls(ctx, host.vip === 1, engine, accountId);
  const baseResponse: Record<string, unknown> = {
    host: buildHostPayload(host, await readFleetEngineState(ctx.db)),
    api_calls: apiCalls,
    versions,
    ...quota,
    cdx_silent: versions.cdx_silent,
    engine,
  };
  Object.assign(baseResponse, await readAuthQuotaSnapshots(
    ctx, host, engine, accountId, quota.quota_unlimited,
  ));
  return baseResponse;
}

async function handleBootstrapAuth(
  app: FastifyInstance,
  ctx: RouteContext,
  host: Host,
  payload: Record<string, unknown>,
  engine: Engine,
  runnerValidation: ReturnType<typeof createRunnerValidationService>,
  authStore: ReturnType<typeof createCanonicalAuthStoreService>,
  projectVersions: RequestVersionProjector,
): Promise<Record<string, unknown>> {
  const candidate = readAuthCandidate(payload);
  if (!candidate)
    return handleRetrieve(app, ctx, host, payload, engine, runnerValidation, projectVersions, authStore);

  const fallbackPayload = payload;
  let discoveryError: unknown;
  try {
    // Same enrollment rule as POST /auth store: only a secure host may enroll an
    // unknown Claude subscription, and no host sync enrolls an unknown identity
    // of another engine. Such a login is refused definitively and gets the
    // canonical account back.
    const { account: matchedAccount } = await new ProviderAccountsService(ctx.db, ctx.keyring).resolveCandidateDetailed(
      candidate,
      engine,
      accountIdFrom(payload.account_id),
      host.id,
      payload.session_id === undefined,
      false,
      host.secure === 1,
    );
    payload = { ...payload, account_id: matchedAccount.id };
  } catch (err) {
    if (
      !(err instanceof ValidationError) &&
      !(err instanceof ApiError && (err.code === 'account_removed' || err.code === 'account_enroll_insecure_host' || err.code === 'account_enroll_required' || err.code === 'account_identity_missing'))
    )
      throw err;
    discoveryError = err;
  }
  const accountId = accountIdFrom(payload.account_id);
  const canonicalRow = await runnerValidation.resolveCanonicalPayload(engine, accountId);
  const validated = runnerValidation.validateCanonicalPayload(canonicalRow);
  const canonicalDigest = validated?.digest ?? null;
  const canonicalLast = validated?.last_refresh ?? null;
  const canonicalAuth = canonicalRow ? runnerValidation.canonicalAuthFromPayload(canonicalRow) : null;
  const candidateLast = typeof candidate.last_refresh === 'string' ? candidate.last_refresh.trim() : '';
  const fallbackRow =
    canonicalRow ??
    (await runnerValidation.resolveCanonicalPayload(engine, accountIdFrom(fallbackPayload.account_id)));
  const fallbackValidated = runnerValidation.validateCanonicalPayload(fallbackRow);
  const candidateMatchesFailedCanonical =
    fallbackRow?.verificationState === 'failed' && fallbackValidated
      ? credentialPairMatches(
          runnerValidation.ensureAuthsFallback(candidate, engine),
          fallbackValidated.auth,
          engine,
        )
      : null;
  const annotateFailedCanonicalMatch = (response: Record<string, unknown>): Record<string, unknown> =>
    candidateMatchesFailedCanonical === null
      ? response
      : {
          ...response,
          candidate_matches_failed_canonical: candidateMatchesFailedCanonical,
        };
  const serveDefinitiveCandidateFallback = async (): Promise<Record<string, unknown>> => {
    const fallback = annotateFailedCanonicalMatch(
      await handleRetrieve(
        app,
        ctx,
        host,
        canonicalRow ? payload : fallbackPayload,
        engine,
        runnerValidation,
        projectVersions,
        authStore,
      ),
    );
    // This signal authorizes the wrapper to replace a locally newer candidate
    // with the older canonical. Emit it only when the candidate failure was
    // deterministic AND this response actually carries a verified canonical
    // blob. A failed/pending canonical or upload_required response must never
    // grant that authority.
    return servesVerifiedCanonicalAuth(fallback)
      ? {
          ...fallback,
          candidate_credential_rejected: true,
          candidate_rejected_definitive: true,
        }
      : { ...fallback, candidate_credential_rejected: true };
  };
  if (discoveryError) return serveDefinitiveCandidateFallback();
  if (candidateLast) {
    try {
      assertReasonableLastRefresh(candidateLast, 'auth_candidate.last_refresh');
    } catch (err) {
      if (err instanceof ValidationError) return serveDefinitiveCandidateFallback();
      throw err;
    }
  }

  if (canonicalRow && canonicalDigest && canonicalLast && validated && canonicalAuth) {
    const candidateDigest = canonicalizedCandidateDigest(
      candidate,
      candidateLast || canonicalLast,
      engine,
      runnerValidation,
    );
    if (candidateDigest === canonicalDigest && canonicalRow.verificationState === 'verified') {
      // Candidate already matches canonical: this is the common warm-launch
      // path. Startup must not wait on live runner probes; use the latest stored
      // verdict from the background auth-verification worker.
      const baseResponse = await buildRetrieveBaseResponse(ctx, host, payload, engine, projectVersions);
      baseResponse.canonical_generation = canonicalRow.generation ?? undefined;
      baseResponse.account_id = canonicalRow.accountId ?? undefined;
      baseResponse.account_pool = true;
      let servedDigest = canonicalDigest;
      let servedLast = canonicalLast;
      {
        const ttlSeconds = Number(ctx.env.AUTH_RUNNER_VERIFY_TTL_SECONDS ?? 900);
        const verdict = authStore.servedVerificationSnapshot({
          engine,
          hostId: host.id,
          row: {
            id: canonicalRow.id,
            verificationState: canonicalRow.verificationState,
            verificationCheckedAt: canonicalRow.verificationCheckedAt,
            verificationReason: canonicalRow.verificationReason,
          },
          auth: canonicalAuth,
          digest: canonicalDigest,
          lastRefresh: canonicalLast,
          ttlSeconds,
        });
        baseResponse.verification_state = verdict.state;
        if (verdict.reason) baseResponse.verification_reason = verdict.reason;
        if (verdict.state !== 'verified') {
          return {
            ...baseResponse,
            canonical_last_refresh: servedLast,
            canonical_digest: servedDigest,
            status: 'outdated',
          };
        }
        servedDigest = verdict.digest;
        servedLast = verdict.lastRefresh;
      }
      await touchHostAuthState(ctx.db, host.id, canonicalRow.id, servedDigest, engine);
      await touchHostAuthFields(ctx.db, host.id, servedLast, servedDigest, engine);
      return {
        ...baseResponse,
        canonical_last_refresh: servedLast,
        canonical_digest: servedDigest,
        status: 'valid',
      };
    }
    if (
      candidateLast &&
      compareOptionalAuthStamps(candidateLast, canonicalLast) < 0 &&
      canonicalRow.verificationState !== 'failed' &&
      canonicalRow.verificationState !== 'pending'
    ) {
      return handleRetrieve(
        app,
        ctx,
        host,
        retrievePayloadWithCandidateFreshness(payload, candidateLast),
        engine,
        runnerValidation,
        projectVersions,
        authStore,
      );
    }
  }

  // A store attempt can change runner/version state even when it falls back
  // to retrieve. Do not reuse the pre-store bootstrap snapshot in either case.
  projectVersions.invalidate();
  try {
    const stored = await authStore.storeCandidate({
      auth: candidate,
      accountId,
      autoEnroll: host.secure === 1,
      engine,
      sourceHostId: host.id,
      requireLastRefresh: false,
      logAction: 'auth.store',
      logDetails: { source: 'sync.bootstrap' },
      sourceKind: 'host',
      baseCanonicalGeneration:
        typeof payload.base_canonical_generation === 'number' ? payload.base_canonical_generation : null,
    });
    const baseResponse = await buildRetrieveBaseResponse(ctx, host, payload, engine, projectVersions);
    return { ...baseResponse, ...stored, account_pool: true };
  } catch (err) {
    app.log.warn(
      { err, host: host.fqdn, engine },
      'bootstrap auth_candidate store failed; falling back to retrieve',
    );
    // A successful runner probe may already have consumed/rotated the
    // candidate's refresh token. If its replacement bytes are unusable, the
    // pre-refresh candidate is no longer safe to launch and an ordinary
    // retrieve fallback would hide that fact from concurrent wrappers.
    if (err instanceof ApiError && err.code === 'runner_updated_auth_invalid') throw err;
    // Nobody could say which account the candidate belongs to. The retrieve
    // fallback below is scoped to the caller's saved account and would hand
    // out that account's blob for an older-stamped candidate of another one.
    if (err instanceof ApiError && err.code === 'account_identity_unavailable') throw err;
    // Deterministic candidate rejection (422): malformed/unusable credentials
    // or a definitive live-provider rejection. Do NOT carry their freshness
    // into the fallback. That lets retrieve serve a verified canonical and
    // heal the host; the explicit response flag tells the wrapper this is the
    // one safe exception to its local-newer anti-clobber rule.
    if (err instanceof ValidationError) {
      return serveDefinitiveCandidateFallback();
    }
    // CRITICAL (infrastructure failures only, e.g. runner outage): carry the
    // candidate's freshness into the fallback. The bundle payload has no
    // top-level last_refresh, so without this the retrieve compares
    // incoming=0 against the canonical stamp, reports the host "outdated",
    // and serves the OLDER canonical blob — which the wrapper then writes
    // over the fresher local login the store just failed to accept. With the
    // stamp threaded through, retrieve answers `upload_required` (no blob)
    // and the host keeps its newer credentials.
    return annotateFailedCanonicalMatch(
      await handleRetrieve(
        app,
        ctx,
        host,
        retrievePayloadWithCandidateFreshness(canonicalRow ? payload : fallbackPayload, candidateLast),
        engine,
        runnerValidation,
        projectVersions,
        authStore,
      ),
    );
  }
}

function credentialPairMatches(
  candidate: Record<string, unknown>,
  canonical: Record<string, unknown>,
  engine: Engine,
): boolean | null {
  const candidateIdentity = inspectCredential(candidate, engine);
  const canonicalIdentity = inspectCredential(canonical, engine);
  if (!candidateIdentity || !canonicalIdentity) return null;
  return (
    candidateIdentity.kind === canonicalIdentity.kind &&
    candidateIdentity.access === canonicalIdentity.access &&
    candidateIdentity.refresh === canonicalIdentity.refresh
  );
}

function servesVerifiedCanonicalAuth(response: Record<string, unknown>): boolean {
  return (
    response.status === 'outdated' &&
    response.verification_state === 'verified' &&
    response.auth !== null &&
    typeof response.auth === 'object' &&
    !Array.isArray(response.auth)
  );
}

/**
 * Returns a retrieve payload whose `last_refresh` reflects the freshness of
 * the auth_candidate the host presented. Candidates from vanilla `codex login`
 * carry no last_refresh; "now" is the honest stand-in — the host just minted
 * or presented the file in this very request.
 */
function retrievePayloadWithCandidateFreshness(
  payload: Record<string, unknown>,
  candidateLast: string,
): Record<string, unknown> {
  const stamp = candidateLast || nowIso();
  return { ...payload, last_refresh: stamp };
}

function readAuthCandidate(payload: Record<string, unknown>): Record<string, unknown> | null {
  const candidate = payload.auth_candidate;
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return null;
  return candidate as Record<string, unknown>;
}

function compareOptionalAuthStamps(a: string | null, b: string | null): number {
  if (!a) return b ? -1 : 0;
  if (!b) return 1;
  return compareRfc3339(a, b) ?? -1;
}

function canonicalizedCandidateDigest(
  candidate: Record<string, unknown>,
  lastRefresh: string,
  engine: Engine,
  runnerValidation: ReturnType<typeof createRunnerValidationService>,
): string | null {
  const withFallback = runnerValidation.ensureAuthsFallback(candidate, engine);
  const entries = runnerValidation.normalizeAuthEntries(withFallback, engine);
  if (entries.length === 0) return null;
  const canonical = runnerValidation.canonicalizeAuthPayload(withFallback, entries, lastRefresh, engine);
  return runnerValidation.calculateDigest(JSON.stringify(canonical));
}

async function handleStore(
  app: FastifyInstance,
  ctx: RouteContext,
  host: Host,
  payload: Record<string, unknown>,
  engine: Engine,
  authStore: ReturnType<typeof createCanonicalAuthStoreService>,
  runnerValidation: ReturnType<typeof createRunnerValidationService>,
  projectVersions: RequestVersionProjector,
): Promise<Record<string, unknown>> {
  const incoming = extractAuthPayload(payload);
  const enroll = payload.enroll === true;
  // An explicit additional-account login never carries a lease or binding.
  if (enroll && (payload.session_id !== undefined || payload.account_id !== undefined))
    throw new ValidationError('enroll must not be combined with session_id or account_id', { param: 'enroll' });
  if (enroll && host.secure !== 1)
    throw new ForbiddenError('Insecure hosts may not enroll provider accounts', 'account_enroll_insecure_host');
  let stored;
  try {
    stored = await authStore.storeCandidate({
      auth: incoming,
      accountId: accountIdFrom(payload.account_id),
      accountHint: payload.session_id === undefined,
      enrollAccount: enroll,
      autoEnroll: host.secure === 1,
      engine,
      sourceHostId: host.id,
      requireLastRefresh: true,
      logAction: 'auth.store',
      sourceKind: 'host',
      baseCanonicalGeneration:
        typeof payload.base_canonical_generation === 'number' ? payload.base_canonical_generation : null,
    });
  } catch (err) {
    app.log.warn({ err, host: host.fqdn, engine }, 'auth store failed');
    throw err;
  }
  const now = nowIso();
  // Atomic SQL increment — avoids lost updates from concurrent requests
  // reading the same stale `host.apiCalls` snapshot.
  const apiCalls = await recordAuthCall(ctx.db, host);

  const summary = await projectVersions(engine);
  const quota = await readQuotaControls(ctx, host.vip === 1, engine, stored.account_id);

  const response: Record<string, unknown> = {
    ...stored,
    account_pool: true,
    api_calls: apiCalls,
    versions: summary,
    ...quota,
    cdx_silent: summary.cdx_silent,
    host: buildHostPayload(host, await readFleetEngineState(ctx.db)),
  };
  Object.assign(response, await readAuthQuotaSnapshots(
    ctx, host, engine, stored.account_id, quota.quota_unlimited,
  ));
  return response;
}

// ───────────────────────────────────────────────────────────────────────────
// Helpers
// ───────────────────────────────────────────────────────────────────────────

function resolvePublicBaseUrl(req: FastifyRequest, envBase: string | undefined): string {
  if (envBase) return envBase.replace(/\/+$/, '');
  const proto = headerString(req.headers['x-forwarded-proto']) ?? req.protocol ?? 'http';
  const host = headerString(req.headers['x-forwarded-host']) ?? headerString(req.headers.host) ?? 'localhost';
  return `${proto}://${host}`;
}

function headerString(value: string | string[] | undefined): string | undefined {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && value.length > 0) return value[0];
  return undefined;
}

function readPayload(body: unknown): Record<string, unknown> {
  if (body && typeof body === 'object' && !Array.isArray(body)) return body as Record<string, unknown>;
  return {};
}

function normalizeCommand(value: unknown): 'retrieve' | 'store' {
  if (typeof value !== 'string') return 'retrieve';
  const v = value.toLowerCase().trim();
  if (v === '' || v === 'retrieve') return 'retrieve';
  if (v === 'store') return 'store';
  throw new ValidationError('command must be "retrieve" or "store"', { param: 'command' });
}

function extractDigest(payload: Record<string, unknown>, required: boolean): string | null {
  const candidates = [payload.digest, payload.auth_digest, payload.auth_sha];
  for (const c of candidates) {
    if (typeof c !== 'string') continue;
    const trimmed = c.trim().toLowerCase();
    if (!trimmed) continue;
    if (!/^[a-f0-9]{64}$/.test(trimmed)) {
      throw new ValidationError('digest must be a 64-character hex sha256 value', { param: 'digest' });
    }
    return trimmed;
  }
  if (required) throw new ValidationError('digest is required', { param: 'digest' });
  return null;
}

function extractHostUserInput(payload: Record<string, unknown>): {
  username: string | null;
  hostname: string | null;
} {
  const sync = (payload.host_user ?? payload.sync_host_user ?? {}) as Record<string, unknown>;
  const username =
    typeof sync.username === 'string'
      ? sync.username
      : typeof payload.username === 'string'
        ? (payload.username as string)
        : null;
  const hostname =
    typeof sync.hostname === 'string'
      ? sync.hostname
      : typeof payload.hostname === 'string'
        ? (payload.hostname as string)
        : null;
  return { username, hostname };
}

function normalizeBoolean(v: unknown): boolean | null {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0;
  if (typeof v === 'string') {
    const s = v.toLowerCase().trim();
    if (['1', 'true', 'yes', 'on'].includes(s)) return true;
    if (['0', 'false', 'no', 'off'].includes(s)) return false;
  }
  return null;
}

function uniqueNonEmpty(list: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const v of list) {
    if (v && !seen.has(v)) {
      seen.add(v);
      out.push(v);
    }
  }
  return out;
}

async function assertApiNotDisabled(
  versions: ReturnType<typeof createVersionSnapshotService>,
): Promise<void> {
  if (await versions.flag('api_disabled', false)) {
    throw new ApiError('API disabled by administrator', { status: 503, code: 'api_disabled' });
  }
}

/**
 * The insecure window gates credential distribution, not fleet-managed content.
 * A `null` command says this request asked for no credentials at all — the
 * unattended cron tick's content-only bundle — and such a request is admitted
 * without opening an approval, exactly like `command=store` and like every
 * other content route (`/cron/check`, `/wrapper/v2/config`, `/skills`), which
 * have never been gated. Gating it instead produced an approval request per
 * host per tick on a fleet nobody was sitting at, and on Claude hosts the
 * resulting refusal stripped the very managed content the tick had come to
 * converge. It also means content-only traffic no longer slides the window:
 * a poller cannot hold its own access open.
 */
async function maybeEnforceInsecure(
  insecure: ReturnType<typeof createInsecureWindowService>,
  host: Host,
  command: string | null,
  requestIp?: string | null,
  unattended = false,
): Promise<Host> {
  if (command === null || host.secure === 1) return host;
  return insecure.enforce(host, command, requestIp, { unattended });
}

/** A wrapper marks its own background traffic (communicator scheduled resync). */
function unattendedRequest(req: { headers: Record<string, unknown> }): boolean {
  return req.headers['x-cxx-unattended'] === '1';
}

/**
 * `engines`/`engines_list` stay the host *assignment*: wrappers compare them
 * against their signed config for drift. Fleet suspension travels separately
 * in `fleet_disabled_engines`, so a switched-off engine is never mistaken for
 * a removed one. (No comments inside the literal: a contract test parses it.)
 */
function buildHostPayload(host: Host, fleet: FleetEngineState): Record<string, unknown> {
  return {
    fqdn: host.fqdn,
    status: host.status,
    last_refresh: host.lastRefresh ?? null,
    claude_last_refresh: host.claudeLastRefresh ?? null,
    updated_at: host.updatedAt,
    expires_at: host.expiresAt ?? null,
    client_version: host.clientVersion ?? null,
    client_version_override: host.clientVersionOverride ?? null,
    wrapper_version: host.wrapperVersion ?? null,
    api_calls: Number(host.apiCalls ?? 0),
    allow_roaming_ips: host.allowRoamingIps === 1,
    secure: host.secure === 1,
    vip: host.vip === 1,
    insecure_enabled_until: host.insecureEnabledUntil ?? null,
    insecure_grace_until: host.insecureGraceUntil ?? null,
    insecure_window_minutes: host.insecureWindowMinutes ?? null,
    browseros_mcp_enabled: host.browserosMcpEnabled === 1,
    lane_preference: host.lanePreference === 'spark' ? null : (host.lanePreference ?? null),
    model_override: host.modelOverride ?? null,
    reasoning_effort_override: host.reasoningEffortOverride ?? null,
    auto_update_override:
      host.autoUpdateOverride === null || host.autoUpdateOverride === undefined
        ? null
        : host.autoUpdateOverride === 1,
    last_cron_check: host.lastCronCheck ?? null,
    engines: host.engines,
    engines_list: hostEnginesList(host.engines),
    fleet_disabled_engines: disabledEngines(fleet),
    claude_client_version: host.claudeClientVersion ?? null,
    claude_client_version_override: host.claudeClientVersionOverride ?? null,
    claude_wrapper_version: host.claudeWrapperVersion ?? null,
    claude_auth_digest: host.claudeAuthDigest ?? null,
    claude_model_override: host.claudeModelOverride ?? null,
    claude_reasoning_effort_override: host.claudeReasoningEffortOverride ?? null,
    grok_last_refresh: host.grokLastRefresh ?? null,
    kimi_last_refresh: host.kimiLastRefresh ?? null,
    grok_client_version: host.grokClientVersion ?? null,
    kimi_client_version: host.kimiClientVersion ?? null,
    grok_client_version_override: host.grokClientVersionOverride ?? null,
    kimi_client_version_override: host.kimiClientVersionOverride ?? null,
    grok_wrapper_version: host.grokWrapperVersion ?? null,
    kimi_wrapper_version: host.kimiWrapperVersion ?? null,
    grok_auth_digest: host.grokAuthDigest ?? null,
    kimi_auth_digest: host.kimiAuthDigest ?? null,
    grok_model_override: host.grokModelOverride ?? null,
    kimi_model_override: host.kimiModelOverride ?? null,
    grok_reasoning_effort_override: host.grokReasoningEffortOverride ?? null,
    kimi_reasoning_effort_override: host.kimiReasoningEffortOverride ?? null,
  };
}

export async function readQuotaControls(
  ctx: RouteContext,
  vip: boolean,
  engine?: Engine,
  accountId?: number,
): Promise<{
  quota_hard_fail: boolean;
  quota_unlimited: boolean;
  quota_snapshot: Awaited<ReturnType<typeof quotaSnapshot>> | null;
  quota_limit_percent: number;
  quota_week_partition: 0 | 5 | 7;
}> {
  const settings = new SettingsService(ctx.db);
  const rawPartition = ((await settings.getString('quota_week_partition', 'off')) ?? 'off').trim();
  const unlimited = engine ? (await readQuotaPolicy(ctx.db, engine, accountId)).effective.unlimited : false;
  // A drained Codex account is meant to use its week now: the daily share
  // of the week partition would stop the drain on its first day.
  const drained = engine === 'codex' && accountId !== undefined && (await drainActive(ctx.db, accountId));
  const snapshot = engine && accountId ? await quotaSnapshot(ctx.db, accountId, engine) : null;
  const limit = Math.max(50, Math.min(100, await settings.getInt('quota_limit_percent', 95)));
  // Per account: the account's quota reserve lowers the limit its launch runs
  // under (never below 50, the floor both wrapper personas clamp to), so a
  // wrapper that gates (Codex) stops before the operator's share. The
  // fleet-wide launch threshold (no account yet) stays the plain limit.
  const reserve = unlimited ? 0 : (snapshot?.reserve_percent ?? 0);
  return {
    quota_unlimited: unlimited,
    quota_snapshot: snapshot,
    quota_hard_fail: vip || unlimited ? false : await settings.getFlag('quota_hard_fail', true),
    quota_limit_percent: reserve ? Math.max(50, limit - reserve) : limit,
    quota_week_partition: drained ? 0 : rawPartition === '5' ? 5 : rawPartition === '7' ? 7 : 0,
  };
}

/** Alternative-engine advice uses an enabled verified account of that engine.
 * Never query another provider's history with the current engine's account ID.
 * Read only: advice does not acquire leases or refresh provider credentials. */
async function readAuthQuotaSnapshots(
  ctx: RouteContext,
  host: Host,
  engine: Engine,
  accountId: number | undefined,
  unlimited: boolean,
  currentReading?: Record<string, unknown>,
) {
  const advice = await readQuotaAdvice(new SettingsService(ctx.db));
  const enabled = activeHostEngines(host.engines, await readFleetEngineState(ctx.db));
  const alternatives = !unlimited && advice.mode !== 'off';
  const needed: Engine[] = ENGINES.filter(
    (e) => e === engine || (alternatives && enabled.includes(e)),
  );
  const owner = ownerRuntimeFor(ctx.db);
  owner?.assertOwner();
  const snapshot = owner?.state.snapshot();
  const accounts =
    alternatives && snapshot
      ? snapshot
          .table('providerAccounts')
          .all()
          .filter(
            (a) =>
              needed.includes(a.engine as Engine) &&
              a.state === 'enabled' &&
              !a.mergedIntoAccountId &&
              a.payloadId !== null &&
              snapshot.table('authPayloads').get(a.payloadId)?.verificationState === 'verified',
          )
          .sort((a, b) => (b.lastSelectedAt ?? '').localeCompare(a.lastSelectedAt ?? '') || b.id - a.id)
          .map((a) => ({ id: a.id, engine: a.engine }))
      : alternatives
        ? await ctx.db
            .select({ id: providerAccounts.id, engine: providerAccounts.engine })
            .from(providerAccounts)
            .innerJoin(authPayloads, eq(providerAccounts.payloadId, authPayloads.id))
            .where(
              and(
                inArray(providerAccounts.engine, needed),
                eq(providerAccounts.state, 'enabled'),
                isNull(providerAccounts.mergedIntoAccountId),
                eq(authPayloads.verificationState, 'verified'),
              ),
            )
            .orderBy(desc(providerAccounts.lastSelectedAt), desc(providerAccounts.id))
        : [];
  // Pools (engines with more than one account) give the picker the whole
  // pool: the requesting engine relative to its bound account, alternatives
  // as a new launch would see them. Advisory: a failure omits the pool.
  const pools: Partial<Record<Engine, AdvicePool>> = {};
  if (alternatives) {
    const switches = new AccountSwitchService(ctx.db, ctx.keyring);
    for (const target of needed) {
      try {
        const view = await switches.poolView(target, target === engine ? (accountId ?? null) : null);
        if (view.accounts.length > 1) pools[target] = advicePool(view);
      } catch {
        // The single-account comparison stands without pool details.
      }
    }
  }
  const idFor = (target: Engine) =>
    target === engine
      ? accountId
      : (pools[target]?.launch_account_id ?? accounts.find((a) => a.engine === target)?.id);
  const readers = {
    codex: readChatgptSnapshot,
    claude: readClaudeSnapshot,
    grok: readGrokUsageSnapshot,
    kimi: readKimiUsageSnapshot,
  };
  const read = async (target: Engine) => {
    if (!needed.includes(target)) return { status: 'unavailable' };
    if (target === engine && currentReading) return currentReading;
    const id = idFor(target);
    if (target !== engine && id === undefined) return { status: 'unavailable' };
    return readers[target](ctx, id);
  };
  const [codex, claude, grok, kimi] = await Promise.all([
    read(ENGINE_CODEX), read(ENGINE_CLAUDE), read(ENGINE_GROK), read(ENGINE_KIMI),
  ]);
  const readings = { codex, claude, grok, kimi };
  return {
    [engine === ENGINE_CODEX ? 'chatgpt' : engine + '_usage']: readings[engine],
    quota_advice: quotaAdviceSnapshot(unlimited ? { ...advice, mode: 'off' } : advice, enabled, readings, pools),
  };
}

async function readChatgptSnapshot(ctx: RouteContext, accountId?: number): Promise<Record<string, unknown>> {
  const unavailable = {
    status: 'unavailable',
    active_quota_lane: 'normal',
  };
  try {
    const svc = new ChatGptUsageService(ctx.db, undefined, { env: ctx.env, keyring: ctx.keyring, accountId });
    const row = await svc.latest();
    if (!row) return unavailable;
    return {
      ...normalizeChatGptUsageSnapshot(row),
      ...(await svc.dailyUsage(row)),
      // Usage snapshots are account-wide, but the active lane is host state.
      // Shape it at the host response boundary instead of leaking the
      // normal-lane default baked into the account snapshot normalizer. The
      // `spark` lane is retired, so a stale stored preference still reads normal.
      active_quota_lane: 'normal',
    };
  } catch {
    return unavailable;
  }
}

async function readGrokUsageSnapshot(
  ctx: RouteContext,
  accountId?: number,
): Promise<Record<string, unknown>> {
  if (!accountId) return { status: 'unavailable' };
  try {
    return grokUsageAuthFields(await readGrokUsage(ctx.db, accountId));
  } catch {
    return { status: 'unavailable' };
  }
}
async function readKimiUsageSnapshot(
  ctx: RouteContext,
  accountId?: number,
): Promise<Record<string, unknown>> {
  if (!accountId) return { status: 'unavailable' };
  try {
    return kimiUsageAuthFields(await readKimiUsage(ctx.db, accountId));
  } catch {
    return { status: 'unavailable' };
  }
}

async function readClaudeSnapshot(ctx: RouteContext, accountId?: number): Promise<Record<string, unknown>> {
  // Statusline reports are already computed by Claude Code. A startup read
  // never polls the provider or renews fetched_at on an old observation.
  try {
    const row = await new ClaudeUsageService(ctx.db, accountId).latest();
    if (row) return { status: 'ok', ...normalizeClaudeUsageSnapshot(row) };
  } catch {
    // Usage telemetry is advisory; an unavailable snapshot must not break auth.
  }
  return { status: 'unavailable' };
}

function accountIdFrom(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1)
    throw new ValidationError('account_id must be a positive integer');
  return value;
}
function opaqueId(value: unknown, field: string): string {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{16,64}$/.test(value))
    throw new ValidationError(`${field} must be an opaque 16-64 character identifier`);
  return value;
}

async function enforceAccountSession(
  accounts: ProviderAccountsService,
  hostId: number,
  engine: Engine,
  payload: Record<string, unknown>,
) {
  const submitted = accountIdFrom(payload.account_id);
  if (submitted !== undefined) payload.account_id = await accounts.canonicalId(submitted, engine);
  if (payload.session_id === undefined) return;
  const session = await accounts.session(hostId, engine, opaqueId(payload.session_id, 'session_id'));
  const accountId = accountIdFrom(payload.account_id);
  // A sibling process may have committed a live switch for this scope before
  // this wrapper's next heartbeat; the lease is authoritative. Outside Claude
  // that holds only for a lease that advertised switch_modes: an older wrapper
  // never follows a moved binding, so its mismatch stays an error.
  if (accountId !== undefined && accountId !== session.accountId && engine !== ENGINE_CLAUDE && decodeSwitchModes(session.switchModes).length === 0)
    throw new ValidationError('Account does not match session');
  payload.account_id = session.accountId;
}
