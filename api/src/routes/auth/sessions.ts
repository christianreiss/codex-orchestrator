/** Account-lease routes: the rescue session and `/auth/sessions` (launch, adopted, modes, heartbeat, release). */
import { rescueAccess, rescueHostId, isRescueMediaHost, verifyRescueToken } from '../../services/rescue-identity.js';
import { extractApiKey, hashApiKey } from '../../util/api-key-helpers.js';
import { decryptOrNull } from '../../security/secret-box.js';
import { bindOwnerHostPrincipal, resolveOwnerHost } from '../../control-plane/state/admission.js';
import { addOwnerResponseProof } from '../../control-plane/state/runtime.js';
import { ownedEngineState } from '../../control-plane/state/messaging.js';
import { ApiError, UnauthorizedError, ForbiddenError, LockedError, ValidationError, ServiceUnavailableError } from '../../http/errors.js';
import { insecureWindowActive } from '../../services/insecure-window.js';
import { appendAuditLog } from '../../services/audit-log.js';
import { readLiveSwitch } from '../../services/account-switch.js';
import { encodeLeaseModes } from '../../services/account-policy.js';
import { type FastifyRequest } from 'fastify';
import { eq } from 'drizzle-orm';
import { hosts as hostsTable } from '../../db/schema.js';
import { nowIso } from '../../util/timestamp.js';
import { ENGINE_CLAUDE, ENGINE_GROK, ENGINE_KIMI } from '../../util/engine.js';
import { MYTHOS_UNAVAILABLE, isMythosModel, leaseModelInput, mythosUnavailable } from '../../services/model-entitlements.js';
import { createGrokAuthOwner } from '../../services/grok-auth-owner.js';
import { createKimiAuthOwner } from '../../services/kimi-auth-owner.js';
import { resolveProviderAccount } from '../../services/provider-account-reference.js';
import { applyHostVersionPolicy } from '../../services/version-snapshot.js';
import { kimiUsageAuthFields, readKimiUsage } from '../../services/kimi-usage.js';
import { activeHostEngines, assertHostEngineAssigned, assertHostEngineEnabled } from '../../services/host-engine-policy.js';
import { readFleetEngineState } from '../../services/engine-switch.js';
import { resolveAuthRequestEngine } from './engine-resolution.js';
import { readPayload, assertApiNotDisabled, maybeEnforceInsecure, unattendedRequest, accountIdFrom, opaqueId } from './shared.js';
import { type AuthRoutesCore } from './core.js';
import { readQuotaControls, readAuthQuotaSnapshots } from '../../services/auth-quota-view.js';

/** How many other accounts a new launch tries when its pick cannot be used (`POST /auth/sessions`). */
const LAUNCH_FALLBACK_ATTEMPTS = 2;

export function registerSessionRoutes(core: AuthRoutesCore): void {
  const { app, ctx, insecure, hostAuth, versions, runnerValidation, runner, accounts, switches, sessionExtras } = core;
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
    let host = resolveOwnerHost(ctx.db, hashApiKey(key), key);
    if (!host || host.id !== id || !isRescueMediaHost(host) || host.status !== 'active' ||
        (host.expiresAt && Date.parse(host.expiresAt) <= Date.now()))
      throw new UnauthorizedError('Inactive rescue identity');
    const launch = action === 'start' || action === 'heartbeat';
    if (launch && !insecureWindowActive(host)) {
      const closed = (message: string) => new ForbiddenError(message, 'rescue_approval_required');
      // Only a start the approval would let through asks for it. A heartbeat belongs to a session whose access was closed.
      if (action === 'heartbeat' || !activeHostEngines(host.engines, await readFleetEngineState(ctx.db)).includes(engine))
        throw closed('Open the rescue host window in the fleet portal');
      host = await insecure.enforce(host, 'rescue', req.clientIp, { rescueEngine: engine }).catch((error: unknown) => {
        if (error instanceof LockedError) throw closed('Access requested; allow it in the fleet portal');
        if (error instanceof ForbiddenError && error.code === 'insecure_denied') throw closed('Open the rescue host window in the fleet portal');
        throw error;
      });
    }
    if (launch) {
      host = await hostAuth.authenticate({
        headers: { authorization: 'Bearer ' + key }, method: 'POST', clientIp: req.clientIp, query: {},
      } as FastifyRequest);
      if (!isRescueMediaHost(host) || !insecureWindowActive(host))
        throw new ForbiddenError('Rescue access closed', 'rescue_approval_required');
    }
    bindOwnerHostPrincipal(ctx.db, host, launch);
    addOwnerResponseProof('rescue-policy', snapshot => {
      const current = snapshot.hosts.get(id);
      if (!current || !isRescueMediaHost(current)) throw new UnauthorizedError('Rescue identity changed');
      if (action !== 'release') assertHostEngineEnabled(current, engine, ownedEngineState(snapshot));
    });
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
    // The model this launch runs (Claude; other engines: ignored). A Mythos
    // model needs an account marked CVP-verified (model-entitlements.ts).
    const model = leaseModelInput(engine, payload.model);
    const mythosLaunch = isMythosModel(model);
    const refuseMythos = async (reason: string, accountId: number | null) => {
      await appendAuditLog(ctx.db, {
        hostId: host.id,
        engine,
        action: 'provider_account.mythos_launch_refused',
        details: JSON.stringify({ engine, scope_id: scope, session_id: sessionId, model, account_id: accountId, reason }),
        createdAt: nowIso(),
      }).catch((err) => req.log.warn({ err }, 'mythos launch refusal audit failed'));
    };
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
      let lease: Awaited<ReturnType<typeof accounts.acquire>>;
      try {
        lease = await accounts.acquire(
          host.id,
          engine,
          scope,
          sessionId,
          threshold,
          preferred,
          ownershipMode,
          { switchModes: payload.switch_modes, switchModesPending: payload.switch_modes_pending, prefer: exclude.length ? undefined : prefer, exclude, model },
        );
      } catch (error) {
        // A Mythos launch in a new scope found no CVP-verified account it may take (no lease was kept).
        if (error instanceof ApiError && error.code === MYTHOS_UNAVAILABLE)
          await refuseMythos(preferred !== undefined ? 'preferred_not_cvp' : exclude.length ? 'cvp_accounts_unusable' : 'no_cvp_account', preferred ?? null);
        throw error;
      }
      const mayFallBack = preferred === undefined && !lease.joined && attempt < LAUNCH_FALLBACK_ATTEMPTS;
      // A launch that joined (or restated) without a mode the scope shares
      // leaves a pending switch nobody executes: withdrawn.
      if (lease.joined) await switches.withdrawUnexecutable(host.id, engine, scope).catch(() => false);
      // Claude Mythos: the scope's account may not serve it. A NEW launch
      // that joined such a scope keeps the join while another CVP-verified
      // account can take the scope (the policy requests a `model` switch);
      // with none it is refused and its lease released. A repeated acquire of
      // a running session is never refused.
      let modelAccess: Awaited<ReturnType<typeof switches.modelAccess>> = null;
      if (engine === ENGINE_CLAUDE) {
        modelAccess = await switches.modelAccess(host.id, engine, sessionId);
        if (modelAccess?.required === 'mythos' && !modelAccess.satisfied) {
          if (mythosLaunch && lease.joined && !lease.repeated && !(await switches.mythosCandidateExists(engine, lease.account.id))) {
            await accounts.release(host.id, engine, sessionId);
            await refuseMythos('join_no_cvp_target', lease.account.id);
            throw mythosUnavailable(`the running scope this launch joins is bound to ${lease.account.label}, which is not CVP-verified`);
          }
          if (!modelAccess.switch_requested) {
            await switches.evaluate(engine).catch((err) => app.log.warn({ err }, 'account policy evaluation failed'));
            modelAccess = (await switches.modelAccess(host.id, engine, sessionId)) ?? modelAccess;
          }
        }
      }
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
            sessionId,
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
        // Claude: whether the scope requires Mythos and its account may serve it (old wrappers ignore it).
        ...(modelAccess ? { model_access: modelAccess } : {}),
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
    // Claude: the model the session runs now (a `/model` change); other engines: ignored.
    const model = leaseModelInput(engine, payload.model);
    const { model_changed: modelChanged, ...heartbeat } = await accounts.heartbeat(host.id, engine, sessionId, model);
    if (engine === ENGINE_CLAUDE) {
      let modelAccess = await switches.modelAccess(host.id, engine, sessionId);
      // A change to Mythos on an account that may not serve it asks the policy for a `model` switch now.
      if (modelChanged && modelAccess?.required === 'mythos' && !modelAccess.satisfied && !modelAccess.switch_requested) {
        await switches.evaluate(engine).catch((err) => app.log.warn({ err }, 'account policy evaluation failed'));
        modelAccess = (await switches.modelAccess(host.id, engine, sessionId)) ?? modelAccess;
      }
      return { ...heartbeat, ...(await sessionExtras(host.id, engine, sessionId)), ...(modelAccess ? { model_access: modelAccess } : {}) };
    }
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
}
