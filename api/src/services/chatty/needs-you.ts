/**
 * The Overview's "Needs you" list, computed on the server for Chatty's
 * starters (`GET /admin/chatty/starters`).
 *
 * The rule lives in the console (frontend/src/lib/components/dashboard/needs-you.ts
 * and the helpers it reads: accounts/account-state.ts, portal/presence.ts,
 * portal/clients.ts, dashboard/runner-state.ts). This is a port of exactly those
 * rules over the same response rows, kept honest by one shared parity fixture
 * (api/test/fixtures/needs-you-parity.json) that both the API and the console
 * tests assert. Change both, or the fixture fails.
 *
 * Pure: no I/O here; the route gathers the rows with the operator's capabilities.
 */

export type NeedsYouId = 'approvals' | 'agents' | 'access' | 'runner' | 'accounts' | 'stops' | 'feedback';
export type Source<T> = { status: 'hidden' } | { status: 'error' } | { status: 'ok'; value: T };
export interface NeedsYouInput {
  approvals: Source<number>;
  agents: Source<number>;
  access: Source<{ windows: number; fleetUntil: string | null }>;
  runner: Source<number>;
  accounts: Source<{ attention: number; nearQuota: number; either: number; renew?: number | null }>;
  stops: Source<number>;
  feedback: Source<number>;
}
export type NeedsYouTone = 'danger' | 'warning' | 'info';
export interface NeedsYouRow {
  id: NeedsYouId;
  count: number;
  text: string;
  detail?: string;
  href: string;
  tone: NeedsYouTone;
}
export interface NeedsYouState {
  rows: NeedsYouRow[];
  failed: { id: NeedsYouId; label: string }[];
  calm: boolean;
}

export const NEEDS_YOU_LIMIT = 7;
const ORDER: readonly NeedsYouId[] = ['approvals', 'agents', 'access', 'runner', 'accounts', 'stops', 'feedback'];
const SOURCE_LABEL: Record<NeedsYouId, string> = {
  approvals: 'access requests',
  agents: 'waiting agents',
  access: 'temporary access',
  runner: 'verification runner',
  accounts: 'accounts',
  stops: 'stopped sessions',
  feedback: 'feedback',
};
const plural = (count: number, one: string, many: string) => (count === 1 ? one : many);

function row(id: NeedsYouId, input: NeedsYouInput): NeedsYouRow | null {
  switch (id) {
    case 'approvals': {
      const s = input.approvals;
      if (s.status !== 'ok' || s.value <= 0) return null;
      const n = s.value;
      return { id, count: n, tone: 'warning', href: '/hosts?insecure=1', text: `${n} ${plural(n, 'host is', 'hosts are')} waiting for temporary access approval` };
    }
    case 'agents': {
      const s = input.agents;
      if (s.status !== 'ok' || s.value <= 0) return null;
      const n = s.value;
      return { id, count: n, tone: 'warning', href: '/agents', text: `${n} ${plural(n, 'agent is', 'agents are')} waiting for your answer` };
    }
    case 'access': {
      const s = input.access;
      if (s.status !== 'ok') return null;
      const { windows, fleetUntil } = s.value;
      if (fleetUntil)
        return {
          id, count: windows + 1, tone: 'danger', href: '/hosts?insecure=1',
          text: windows > 0
            ? `Fleet-wide temporary access is open, plus ${windows} host ${plural(windows, 'window', 'windows')}`
            : 'Fleet-wide temporary access is open',
        };
      if (windows <= 0) return null;
      return { id, count: windows, tone: 'warning', href: '/hosts?insecure=1', text: `${windows} temporary access ${plural(windows, 'window is', 'windows are')} open` };
    }
    case 'runner': {
      const s = input.runner;
      if (s.status !== 'ok' || s.value <= 0) return null;
      const n = s.value;
      return { id, count: n, tone: 'danger', href: '/dashboard?tab=runner', text: `${n} ${plural(n, 'engine fails', 'engines fail')} login verification` };
    }
    case 'accounts': {
      const s = input.accounts;
      if (s.status !== 'ok' || s.value.either <= 0) return null;
      const { attention, nearQuota, either, renew } = s.value;
      const parts = [attention > 0 && `${attention} ${plural(attention, 'needs', 'need')} attention`, nearQuota > 0 && `${nearQuota} near quota`].filter(Boolean);
      const single = either === 1 && typeof renew === 'number' && Number.isInteger(renew) && renew > 0;
      return {
        id, count: either, tone: attention > 0 ? 'danger' : 'warning', href: single ? `/accounts?login=${renew}` : '/accounts',
        text: `${either} ${plural(either, 'account needs', 'accounts need')} attention or ${plural(either, 'is', 'are')} near quota`,
        detail: parts.join(' · '),
      };
    }
    case 'stops': {
      const s = input.stops;
      if (s.status !== 'ok' || s.value <= 0) return null;
      const n = s.value;
      return { id, count: n, tone: 'warning', href: '/accounts#quota-stops', text: `${n} ${plural(n, 'session stopped', 'sessions stopped')} at a usage limit ${plural(n, 'waits', 'wait')} for a resume` };
    }
    case 'feedback': {
      const s = input.feedback;
      if (s.status !== 'ok' || s.value <= 0) return null;
      const n = s.value;
      return { id, count: n, tone: 'info', href: '/reports', text: `${n} unclaimed feedback ${plural(n, 'report', 'reports')}` };
    }
  }
}

export function needsYou(input: NeedsYouInput): NeedsYouState {
  const rows = ORDER.map((id) => row(id, input)).filter((r): r is NeedsYouRow => r !== null).slice(0, NEEDS_YOU_LIMIT);
  const failed = ORDER.filter((id) => input[id].status === 'error').map((id) => ({ id, label: SOURCE_LABEL[id] }));
  return { rows, failed, calm: rows.length === 0 && failed.length === 0 };
}

/**
 * Chatty's clear state is stricter than the Overview's: the starters may say "Your
 * Needs-you list is clear" only when at least one signal was actually read. With every
 * signal hidden (no permission, module off) no check ran, so the panel keeps its plain
 * greeting instead of claiming a clear list.
 */
export function startersCalm(state: NeedsYouState, input: NeedsYouInput): boolean {
  return state.calm && ORDER.some((id) => input[id].status === 'ok');
}

// ── Accounts (account-state.ts) ─────────────────────────────────────────────
type Row = Record<string, unknown>;
const obj = (value: unknown): Row => (value && typeof value === 'object' ? (value as Row) : {});
export const NEAR_QUOTA_PERCENT = 80;
const ENGINE_ORDER = ['codex', 'claude', 'grok', 'kimi'];

function loginHealthOf(a: Row, now: number): string {
  if (typeof a.login_health === 'string') return a.login_health;
  if (a.refresh_state === 'login_required') return 'rejected';
  if (a.verification_state === 'failed') return 'failed';
  if (a.verification_state !== 'verified') return 'pending';
  const expires = typeof a.access_expires_at === 'string' ? Date.parse(a.access_expires_at) : NaN;
  return Number.isFinite(expires) && expires <= now ? 'unchecked' : 'ok';
}
const needsAttention = (a: Row, now: number) => ['rejected', 'failed'].includes(loginHealthOf(a, now));
const loginNeedsRenewal = (a: Row, now: number) => loginHealthOf(a, now) === 'rejected';
const isDraining = (a: Row) => obj(a.drain).state === 'active';
function peakUsage(a: Row): number | null {
  const usage = obj(a.usage);
  const windows = Array.isArray(usage.windows) ? usage.windows : [];
  const values = [usage.short_used_percent, usage.weekly_used_percent, obj(usage.current_window).used_percent, ...windows.map((w) => obj(w).used_percent)]
    .filter((v): v is number => typeof v === 'number');
  return values.length ? Math.max(...values) : null;
}
const unlimited = (a: Row) => !!obj(a.quota_policy).unlimited;
const isNearQuota = (a: Row) => !unlimited(a) && !isDraining(a) && (peakUsage(a) ?? 0) >= NEAR_QUOTA_PERCENT;
const isUsable = (a: Row) => (a.pool ? !!obj(a.pool).usable : a.state === 'enabled' && a.verification_state === 'verified');
function poolScore(a: Row): number | null {
  if (a.pool) return typeof obj(a.pool).score === 'number' ? (obj(a.pool).score as number) : null;
  return unlimited(a) ? 0 : peakUsage(a);
}
const hasHeadroom = (a: Row) => isUsable(a) && (poolScore(a) ?? 0) < NEAR_QUOTA_PERCENT;

/** `nearQuotaCounted`: an engine with several usable accounts counts only when none has headroom. */
function nearQuotaCounted(accounts: Row[]): Row[] {
  const engines = [...new Set(accounts.map((a) => String(a.engine)))].sort((x, y) => ENGINE_ORDER.indexOf(x) - ENGINE_ORDER.indexOf(y));
  return engines.flatMap((engine) => {
    const mine = accounts.filter((a) => a.engine === engine);
    const usable = mine.filter(isUsable);
    const headroom = usable.filter(hasHeadroom);
    const high = mine.filter((a) => !isDraining(a) && (isNearQuota(a) || (isUsable(a) && !hasHeadroom(a))));
    const near = usable.length > 1 ? headroom.length === 0 : high.length > 0;
    return near ? high : [];
  });
}

/** The Overview's accounts signal over `GET /admin/accounts` rows of switched-on engines. */
export function accountsSignal(rows: readonly unknown[], enabledEngines: readonly string[], canLogin: boolean, now: number) {
  const accounts = rows.map(obj).filter((a) => enabledEngines.includes(String(a.engine)));
  const high = new Set(nearQuotaCounted(accounts).map((a) => a.id));
  const listed = accounts.filter((a) => needsAttention(a, now) || high.has(a.id));
  const renew = listed.length === 1 && loginNeedsRenewal(listed[0]!, now) && canLogin ? Number(listed[0]!.id) : null;
  return { attention: accounts.filter((a) => needsAttention(a, now)).length, nearQuota: high.size, either: listed.length, renew };
}

// ── Agents (portal/presence.ts, portal/clients.ts) ──────────────────────────
interface Timings { heartbeat_fresh_seconds?: number; relay_fresh_seconds?: number; working_fresh_seconds?: number }
const HEARTBEAT_FRESH_MS = 45_000;
const positiveWindow = (seconds: unknown, fallback: number) =>
  typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : fallback;
function fresh(value: unknown, now: number, freshMs: number) {
  const at = typeof value === 'string' && value ? Date.parse(value) : NaN;
  return Number.isFinite(at) && Number.isFinite(now) && at <= now && now - at <= freshMs;
}
function receiverFresh(a: Row, now: number) {
  return a.presence_source === 'connection'
    ? a.presence !== 'offline' && a.presence !== 'ended'
    : !!a.receiver && fresh(obj(a.receiver).heartbeat_at, now, 45_000);
}
function livePresence(a: Row, now: number, t: Timings): string {
  if (a.presence === 'ended' || a.ended_at) return 'ended';
  if (a.presence === 'offline') return 'offline';
  if (a.presence_source !== 'connection' && !fresh(a.heartbeat_at, now, positiveWindow(t.heartbeat_fresh_seconds, HEARTBEAT_FRESH_MS))) return 'offline';
  if (a.receiver) {
    const r = obj(a.receiver);
    const sources = Array.isArray(r.sources) ? r.sources.map(obj) : [];
    if (!receiverFresh(a, now) || !sources.some((s) => s.source === 'portal' && s.state === 'ready') || r.failure)
      return a.presence === 'working' ? 'working' : 'idle';
  }
  const relayFresh = a.relay_enabled !== false && (a.presence_source === 'connection' || a.relay_heartbeat_at === undefined
    ? !!a.relay_ready
    : fresh(a.relay_heartbeat_at, now, positiveWindow(t.relay_fresh_seconds, 60_000)));
  if (a.presence === 'listening' && !relayFresh) return 'idle';
  if (a.presence === 'working' && typeof t.working_fresh_seconds === 'number' && !fresh(a.active_turn_started_at, now, positiveWindow(t.working_fresh_seconds, 0)))
    return relayFresh ? 'listening' : 'idle';
  return String(a.presence);
}

/** `countAwaitingAnswer`: online, not read-only, and carrying an open question or an unrated notice. */
export function agentsSignal(sessions: readonly unknown[], now: number, timings: Timings = {}): number {
  return sessions.map(obj).filter((a) => {
    if (a.read_only) return false;
    const presence = livePresence(a, now, timings);
    if (!['listening', 'working', 'idle'].includes(presence)) return false;
    return !!(a.pending_prompt || (a.attention && !obj(a.attention).severity));
  }).length;
}

// ── Temporary access (api/hosts.ts isInsecureWindowActive) ──────────────────
export function accessSignal(hosts: readonly unknown[], fleetWindow: { open?: boolean; until?: string | null } | undefined, now: number) {
  const windows = hosts.map(obj).filter((h) => {
    if (h.secure) return false;
    const until = typeof h.insecure_enabled_until === 'string' ? Date.parse(h.insecure_enabled_until) : NaN;
    return Number.isFinite(until) && until > now;
  }).length;
  return { windows, fleetUntil: fleetWindow?.open ? (fleetWindow.until ?? null) : null };
}

// ── Runner (dashboard/runner-state.ts) ──────────────────────────────────────
function runnerToken(runner: Row | null, engine: string): string {
  if (!runner) return 'idle';
  if (!runner.configured) return 'unconfigured';
  const direct = obj(runner.engines)[engine];
  const legacy = runner.last_result && typeof runner.last_result === 'object' && !Array.isArray(runner.last_result) ? obj(runner.last_result)[engine] : undefined;
  const status = direct && typeof direct === 'object' ? obj(direct) : legacy && typeof legacy === 'object' && !Array.isArray(legacy) ? obj(legacy) : null;
  const raw = String(status?.state ?? '').toLowerCase();
  if (['running', 'ok', 'fail', 'idle'].includes(raw)) return raw;
  return runner.ready ? 'idle' : 'fail';
}
export function runnerSignal(runner: unknown, enabledEngines: readonly string[]): number {
  const value = runner && typeof runner === 'object' ? (runner as Row) : null;
  return enabledEngines.filter((engine) => runnerToken(value, engine) === 'fail').length;
}

// ── Starters ────────────────────────────────────────────────────────────────
/** What a starter sends: an ordinary question about the row's subject, answered from live reads. */
const PROMPTS: Record<NeedsYouId, string> = {
  approvals: 'Which hosts are waiting for temporary access approval, and what should I check before approving?',
  agents: 'Which agents are waiting for my answer, and what do they need from me?',
  access: 'Which temporary access windows are open right now, and should any of them be closed?',
  runner: 'Why does login verification fail, and how do I fix it?',
  accounts: 'Which accounts need attention or are near quota, and what should I do about it?',
  stops: 'Which sessions stopped at a usage limit, and can they resume?',
  feedback: 'Summarize the unclaimed feedback reports and say which one to pick up first.',
};
export interface NeedsYouStarter {
  id: NeedsYouId;
  /** The Overview's own sentence, so the two read the same (UX-30). */
  label: string;
  detail?: string;
  prompt: string;
  count: number;
  tone: NeedsYouTone;
}
export function needsYouStarters(state: NeedsYouState): NeedsYouStarter[] {
  return state.rows.map((r) => ({ id: r.id, label: r.text, ...(r.detail ? { detail: r.detail } : {}), prompt: PROMPTS[r.id], count: r.count, tone: r.tone }));
}

/** Page-aware starters: ordinary questions that go out with the page context. */
export function pageStarters(page: string | undefined, kind: string | undefined): Array<{ label: string; prompt: string }> {
  const q = (label: string) => ({ label, prompt: label });
  switch (kind) {
    case 'host': return [q("Explain this host's current state"), q('Which engines can this host use?')];
    case 'project': return [q("Summarize this project's board"), q('What changed in this project recently?')];
    case 'skill': return [q('Explain what this skill does')];
    case 'workflow': return [q('Explain what this workflow does'), q('How did its recent runs go?')];
    case 'workflow_run': return [q('Where does this run stand?'), q('Is anything blocking this run?')];
    case 'account': return [q('How much quota is left on this account?')];
  }
  switch (page) {
    case 'hosts': return [q('Which hosts need attention?'), q('Which hosts have not checked in lately?')];
    case 'accounts': return [q('How much quota is left on each engine?'), q('Which accounts need a new login?')];
    case 'workflows': return [q('Which workflow runs need attention?')];
    case 'settings': return [q("What do Chatty's settings control?")];
    case 'agents': return [q('Which agents are waiting on me?')];
    default: return [q('How much quota is left on each engine?'), q('What changed in the fleet today?')];
  }
}
