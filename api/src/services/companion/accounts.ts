import { loginEndsAt } from '../login-expiry.js';
import { providerAccountSessions } from '../../db/schema.js';
import { ownerRuntimeFor } from '../../control-plane/state/runtime.js';
import { isLiveLease } from '../../control-plane/streams/provider-lease-rules.js';
import { ProviderAccountsService } from '../provider-accounts.js';
import { withAccountDrains, withPoolPositions } from '../../routes/admin/accounts/drain.js';
import { readFleetEngineState } from '../engine-switch.js';
import { readEnginePace } from '../quota-pace/cache.js';
import type { EnginePace } from '../quota-pace.js';
import { DRAIN_MIN_TARGET } from '../account-drain.js';
import { ENGINES, type Engine } from '../../util/engine.js';
import type { RouteContext } from '../../routes/index.js';
import {
  accountRank,
  displayName,
  enginePools,
  extraWindows,
  isDefaultLabel,
  isNearQuota,
  isUsable,
  poolCoveredIds,
  poolScore,
  reservePercent,
  poolState,
  poolUsageText,
  readingAge,
  renewalState,
  rowStatus,
  serverReadNote,
  sessionHosts,
  sortAccounts,
  usageCells,
  quotaExhausted,
  usageLevel,
  type AccountRow,
  type UsageCell,
} from '../account-view.js';

/**
 * `pace.verdict` as the companion names it. Tight (a dry span after an account has refilled; D-17) is
 * its own word, neutral in the app; Too hot (a shortage within 24 h or before the weekly reset) is the
 * warning and carries `action`.
 */
const PACE_VERDICT = { room: 'room', on_course: 'on_course', tight: 'tight', hot: 'too_hot', unknown: 'no_data' } as const;

const shortName = (fqdn: string | null | undefined, id: number) => (fqdn ? fqdn.split('.')[0] || fqdn : `#${id}`);
const passed = (iso: string | null, now: number) => {
  const at = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(at) && at <= now;
};

type Lease = Pick<typeof providerAccountSessions.$inferSelect, 'hostId' | 'engine' | 'scopeId' | 'accountId' | 'desiredAccountId' | 'boundReason' | 'ownershipMode' | 'expiresAt'>;

/** Live leases, host FQDNs and open quota stops: metadata only, from the owner snapshot when there is one. */
async function fleetRows(ctx: RouteContext, now: string) {
  const owner = ownerRuntimeFor(ctx.db);
  owner.assertOwner();
  const state = owner.state.snapshot();
  const leases = state.table('providerAccountSessions').all().filter((r) => isLiveLease(r, now));
  const fqdns = new Map<number, string>();
  for (const id of new Set(leases.map((r) => r.hostId))) {
    const host = state.table('hosts').get(id);
    if (host) fqdns.set(id, host.fqdn);
  }
  const stops = state.table('agentQuotaStops').all().filter((r) => r.state === 'open');
  return { leases: leases as Lease[], fqdns, stops: stops.map((r) => r.engine) };
}

function windowsOf(row: AccountRow, now: number) {
  const cells = usageCells(row, now);
  // The console greys nothing for a stale reading but captions it; Grok readings are never stale there.
  const stale = row.usage.stale && row.engine !== 'grok';
  const observed = row.usage.fetched_at;
  const window = (slot: 'short' | 'long' | 'extra', cell: UsageCell) => {
    const emulated = cell.kind === 'emulated';
    // A refused window reads full from the refusal itself: it is as old as that, not as the last reading.
    const refused = !emulated && slot !== 'extra' && quotaExhausted(row, now)?.window === slot;
    const at = emulated ? (row.quota_snapshot?.short?.observed_at ?? null) : refused ? (row.quota_exhausted?.at ?? observed) : observed;
    return {
      slot,
      kind: cell.kind,
      label_hours: cell.hours,
      emulated,
      used_percent: cell.used,
      level: usageLevel(cell.used),
      resets_at: cell.reset,
      reset_passed: passed(cell.reset, now),
      observed_at: at,
      stale: stale && !refused,
      reading_age: stale && !refused && cell.used !== null ? readingAge(at, now) : null,
    };
  };
  return {
    windows: [
      ...(cells.short ? [window('short', cells.short)] : []),
      ...(cells.long ? [window('long', cells.long)] : []),
      ...extraWindows(row).map((w) => window('extra', { kind: w.kind, hours: null, used: w.used_percent, reset: w.resets_at })),
    ],
    note: cells.note,
  };
}

/** The account's drain as the app edits it; an ended drain is `phase: "ended"` (the console shows it too). */
function drainOf(row: AccountRow) {
  const drain = row.drain as (AccountRow['drain'] & { overdrive?: boolean; started_at?: string }) | null | undefined;
  if (!drain) return null;
  return { target_percent: drain.target_percent, overdrive: drain.overdrive === true, phase: drain.phase, started_at: drain.started_at ?? null };
}

function paceOf(pace: EnginePace | null) {
  if (!pace) return null;
  return {
    verdict: PACE_VERDICT[pace.verdict] ?? 'no_data',
    confidence: pace.confidence,
    since: pace.verdict_since,
    with_room: pace.now.with_room,
    counted: pace.now.counted,
    computed_at: pace.computed_at,
    action: pace.text?.action ?? null,
    // The forecast behind the word, for "all accounts full in 5 d 21 h" and "52% will go unused": the figures of the
    // console's own headline (`quota-pace.ts`), and over how many accounts they are counted.
    dry_from: pace.verdict === 'hot' || pace.verdict === 'tight' ? (pace.dry[0]?.from ?? null) : null,
    unused_points: pace.verdict === 'room' ? Math.round(pace.waste.total) : null,
    paced_accounts: pace.accounts.length,
  };
}

/**
 * `GET /companion/v1/accounts`: the console's account rows judged by the same
 * rules (`account-view.ts`), as codes. Credential-free and maintenance-free:
 * the listing never decrypts a body and never runs `drainRemoved()`, and the
 * pace comes from the owner cache only (`null` while it is cold; the pace
 * worker fills it). Engines switched off fleet-wide, or without an account,
 * are omitted.
 */
export async function companionAccounts(ctx: RouteContext) {
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  const enabled = await readFleetEngineState(ctx.db);
  const listed = (await new ProviderAccountsService(ctx.db, ctx.keyring).list(undefined, { decryptBodies: false })).filter(
    (account) => account.state !== 'removed' && enabled[account.engine as Engine],
  );
  const rows = (await withAccountDrains(ctx.db, await withPoolPositions(ctx.db, listed, nowMs), nowMs)) as unknown as AccountRow[];
  const { leases, fqdns, stops } = await fleetRows(ctx, now);
  const pools = enginePools(rows, nowMs);
  const covered = poolCoveredIds(rows, nowMs);
  const engines = ENGINES.flatMap((engine) => {
    const pool = pools.find((p) => p.engine === engine);
    if (!pool) return [];
    const state = poolState(pool);
    const line = poolUsageText(pool, nowMs);
    const cached = readEnginePace(engine);
    const marks = new Map((cached?.accounts ?? []).map((a) => [a.account_id, a]));
    return [
      {
        engine,
        ceiling_percent: pool.accounts[0]?.drain_ceiling_percent ?? null,
        pool: {
          code: state.code,
          tone: state.tone,
          count: state.count,
          accounts: pool.accounts.length,
          usable: pool.usable.length,
          with_headroom: pool.headroom.length,
          avg_short_percent: pool.avgShort,
          avg_weekly_percent: pool.avgWeekly,
          short_reporting: pool.shortReporting,
          weekly_reporting: pool.weeklyReporting,
          least_used: line?.least_used ?? null,
          usage_line: line,
          draining_account_ids: pool.draining.map((a) => a.id),
        },
        pace: paceOf(cached),
        stops_open: stops.filter((e) => e === engine).length,
        accounts: sortAccounts(pool.accounts, nowMs).map((row) => {
          const status = rowStatus(row, true, nowMs);
          const { windows, note } = windowsOf(row, nowMs);
          const mark = marks.get(row.id);
          return {
            id: row.id,
            name: displayName(row),
            email: row.provider_email ?? row.email ?? null,
            label: isDefaultLabel(row.label) ? null : row.label,
            state: row.state,
            unlimited: row.quota_policy?.unlimited === true,
            rank: accountRank(row, nowMs),
            login: {
              code: status.login.code,
              tone: status.login.tone,
              proof_gap: row.proven === false,
              proof_gap_code: row.proven === false ? (row.proof_gap ?? null) : null,
              checked_at: row.login_checked_at ?? row.verification_checked_at ?? null,
              rejected_host: row.login_rejected_host ?? null,
              access_expires_at: row.access_expires_at ?? null,
              // It works, but ends for good within 3 days: only a new sign-in helps (2026-12-29).
              ends_at: row.state === 'enabled' && !status.login.signIn ? loginEndsAt(row.refresh_expires_at, nowMs) : null,
              // The server's planned renewal (account-renewal.ts): `scheduled`/`overdue` are neutral, `failed` warns.
              renewal: row.renewal ? { ...row.renewal, state: renewalState(row, nowMs) } : null,
              sign_in: status.login.signIn,
            },
            usage: status.usage,
            sessions: {
              count: status.sessions,
              hosts: sessionHosts(row).map((id) => shortName(fqdns.get(id), id)),
              runner: row.sessions.some((s) => s.host_id === 0),
            },
            in_use: status.sessions > 0,
            near_quota: isNearQuota(row),
            pool_covered: covered.has(row.id),
            usable: isUsable(row),
            score: poolScore(row),
            reserve_percent: reservePercent(row),
            // Account controls (account_actions_protocol 1): the stored reserve the app edits, and the drain with its limits.
            reserve_configured_percent: Number((row as unknown as { reserve_percent?: number | null }).reserve_percent ?? 0),
            reserve_suspended: (row as unknown as { reserve_suspended?: boolean }).reserve_suspended === true,
            // The reserve shrinking ahead of the weekly reset (`reserve_release_hours`).
            reserve_releasing: (row as unknown as { reserve_releasing?: boolean }).reserve_releasing === true,
            drain: drainOf(row),
            drain_min_percent: DRAIN_MIN_TARGET,
            drain_max_percent: (row as unknown as { drain_max_percent?: number | null }).drain_max_percent ?? null,
            drain_overdrive_max_percent: (row as unknown as { drain_overdrive_max_percent?: number | null }).drain_overdrive_max_percent ?? null,
            windows,
            note,
            server_read: serverReadNote(row),
            // No mark for an account whose pace is assumed (the server sets `mark` null then).
            pace_mark: !mark?.mark || mark.long.delta == null ? null : Math.round(mark.long.delta),
            pace_mark_kind: mark?.mark ?? null,
          };
        }),
        scopes: scopesOf(leases.filter((l) => l.engine === engine), fqdns),
      },
    ];
  });
  const critical = engines.filter((e) => e.pool.code === 'logins_attention' || e.pool.code === 'no_usable').length;
  const warning = engines.filter((e) => e.pool.code !== 'ok' || e.pace?.verdict === 'too_hot').length;
  return {
    generated_at: now,
    attention: { level: critical ? 'critical' : warning ? 'warning' : 'none', count: warning },
    engines,
  };
}

/** One row per live scope (host + native credential directory), as `AccountSwitchService.scopes` groups them, without its pool read. */
function scopesOf(leases: Lease[], fqdns: ReadonlyMap<number, string>) {
  const groups = new Map<string, Lease>();
  for (const lease of leases) {
    if (lease.hostId <= 0) continue;
    const key = `${lease.hostId}\u0000${lease.scopeId}`;
    if (!groups.has(key)) groups.set(key, lease);
  }
  return [...groups.values()].map((first) => ({
    id: first.scopeId,
    host_id: first.hostId,
    host_short_name: shortName(fqdns.get(first.hostId), first.hostId),
    account_id: first.accountId,
    bound_reason: first.boundReason ?? null,
    pending_switch_account_id: first.desiredAccountId && first.desiredAccountId !== first.accountId ? first.desiredAccountId : null,
  }));
}
