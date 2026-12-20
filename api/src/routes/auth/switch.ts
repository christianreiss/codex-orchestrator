/** Account switching routes: `switch-request`, `pause` and the commit `switch` of `/auth/sessions`. */
import { accountSwitchNoticeContent } from '../../services/account-switch.js';
import { SERVER_RENEWAL_MIN_VALIDITY_S } from '../../services/account-live-proof.js';
import { accountProof, proofInput } from '../../services/account-proof.js';
import { quotaContinuationPending } from '../../services/watchdog-lifecycle.js';
import { AgentMessagingService } from '../../services/agent-messaging.js';
import { quotaNoticeId } from '../../ops/quota-worker.js';
import { ownerRuntimeFor } from '../../control-plane/state/runtime.js';
import { bodiesWithPlanBrief } from '../../services/plans/reinject.js';
import { ApiError, ValidationError, ServiceUnavailableError } from '../../http/errors.js';
import { type Engine, ENGINE_CLAUDE, ENGINE_CODEX, ENGINE_GROK, ENGINE_KIMI } from '../../util/engine.js';
import { createGrokAuthOwner } from '../../services/grok-auth-owner.js';
import { createKimiAuthOwner } from '../../services/kimi-auth-owner.js';
import { kimiSwitchInPlace } from '../../services/kimi-auth.js';
import { assertHostEngineAssigned, assertHostEngineEnabled } from '../../services/host-engine-policy.js';
import { readFleetEngineState } from '../../services/engine-switch.js';
import { inspectCredential } from '../../services/auth-generation.js';
import { resolveAuthRequestEngine } from './engine-resolution.js';
import { readPayload, assertApiNotDisabled, maybeEnforceInsecure, unattendedRequest, accountIdFrom, opaqueId } from './shared.js';
import { type AuthRoutesCore } from './core.js';
import { readQuotaControls } from '../../services/auth-quota-view.js';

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

export function registerSwitchRoutes(core: AuthRoutesCore): void {
  const { app, ctx, insecure, hostAuth, versions, runnerValidation, runner, accounts, switches, sessionExtras } = core;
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
        // A scope running Claude Mythos is advised only CVP-verified accounts.
        const requiresMythos = await switches.leaseRequiresMythos(host.id, engine, sessionId).catch(() => false);
        const view = await switches.poolView(engine, committed.account_id, undefined, null, undefined, null, requiresMythos).catch((err) => {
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
        const bus = new AgentMessagingService(ctx.db, ctx.env, ctx.keyring);
        // A session holding an open plan role also gets its current plan brief
        // (card #2 §5.2, L1): one body per such address, the plain notice for
        // the rest. The notice id deduplicates per target, so it stays shared.
        let snapshot: ReturnType<ReturnType<typeof ownerRuntimeFor>['state']['snapshot']> | null = null;
        try {
          snapshot = ownerRuntimeFor(ctx.db).state.snapshot();
        } catch (err) {
          req.log.warn({ err }, 'account switch notice: plan brief unavailable');
        }
        const bodies = snapshot ? bodiesWithPlanBrief(snapshot, noticed, content) : new Map([[content, noticed]]);
        for (const [body, addresses] of bodies) await bus.noticeAddresses(addresses, body, noticeId);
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
}
