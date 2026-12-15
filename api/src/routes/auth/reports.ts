/** Claude usage and banked-reset reports pushed by the wrapper's statusline. */
import { reconcileQuotaExhaustion } from '../../services/quota-exhaustion.js';
import { noteEarlyReset } from '../../services/quota-reset-early.js';
import { parseRfc3339Millis } from '../../util/timestamp.js';
import { ENGINE_CLAUDE } from '../../util/engine.js';
import { wsPublisher } from '../../ws/publisher.js';
import { CLAUDE_SHORT_WINDOW_MS, CLAUDE_WEEKLY_WINDOW_MS, ClaudeUsageService, reportedClaudeWindow } from '../../services/claude-usage.js';
import { parseCedarEmber } from '../../services/banked-resets/claude.js';
import { applyBankedResetReading } from '../../services/banked-resets/store.js';
import { readEnginePace, statuslinePace } from '../../services/quota-pace/cache.js';
import { assertHostEngineEnabled } from '../../services/host-engine-policy.js';
import { readFleetEngineState } from '../../services/engine-switch.js';
import { readPayload, assertApiNotDisabled, maybeEnforceInsecure, accountIdFrom, opaqueId } from './shared.js';
import { noteClaudeUsageReport } from '../../services/claude-usage-silence.js';
import { type AuthRoutesCore } from './core.js';

export function registerReportRoutes(core: AuthRoutesCore): void {
  const { app, ctx, insecure, hostAuth, versions, accounts, switches } = core;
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
    // The host's statusline runs and sends readings, whatever the pool does with this one
    // (`claude_usage_host_reported_<host>`): a host without it is named on Accounts (2026-12-15).
    await noteClaudeUsageReport(ctx.db, host.id, now);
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
}
