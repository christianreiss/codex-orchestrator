/**
 * The Overview's "Needs you" list, computed on the server for Chatty's
 * starters (`GET /admin/chatty/starters`).
 *
 * The rule lives in the console (frontend/src/lib/components/dashboard/needs-you.ts
 * and the helpers it reads: accounts/account-state.ts, agents/inbox.ts,
 * dashboard/runner-state.ts). This is a port of exactly those
 * rules over the same response rows, kept honest by one shared parity fixture
 * (api/test/fixtures/needs-you-parity.json) that both the API and the console
 * tests assert. Change both, or the fixture fails.
 *
 * Pure: no I/O here; the route gathers the rows with the operator's capabilities.
 */

export type NeedsYouId = 'approvals' | 'agents' | 'access' | 'runner' | 'accounts' | 'resets' | 'stops' | 'feedback';
export type Source<T> = { status: 'hidden' } | { status: 'error' } | { status: 'ok'; value: T };
export interface NeedsYouInput {
  approvals: Source<number>;
  agents: Source<number>;
  access: Source<{ windows: number; fleetUntil: string | null }>;
  runner: Source<number>;
  accounts: Source<{ attention: number; nearQuota: number; either: number; renew?: number | null }>;
  /** Claude banked resets of switched-on engines: expiring within 72 h, and worth using now. Absent: hidden. */
  resets?: Source<{ expiring: number; useNow: number; early?: number; earlyEngine?: string | null }>;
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

export const NEEDS_YOU_LIMIT = 8;
const ENGINE_WORDS: Record<string, string> = { codex: 'Codex', claude: 'Claude', grok: 'Grok', kimi: 'Kimi' };
const ORDER: readonly NeedsYouId[] = ['approvals', 'agents', 'access', 'runner', 'accounts', 'resets', 'stops', 'feedback'];
const SOURCE_LABEL: Record<NeedsYouId, string> = {
  approvals: 'access requests',
  agents: 'waiting agents',
  access: 'temporary access',
  runner: 'verification runner',
  accounts: 'accounts',
  resets: 'banked resets',
  stops: 'stopped sessions',
  feedback: 'feedback',
};
const plural = (count: number, one: string, many: string) => (count === 1 ? one : many);
const HIDDEN: Source<never> = { status: 'hidden' };
const sourceOf = (input: NeedsYouInput, id: NeedsYouId): Source<unknown> => (id === 'resets' ? (input.resets ?? HIDDEN) : input[id]);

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
    case 'resets': {
      const s = input.resets ?? HIDDEN;
      if (s.status !== 'ok') return null;
      const { expiring, useNow, early = 0, earlyEngine = null } = s.value;
      if (expiring <= 0 && useNow <= 0 && early <= 0) return null;
      const soon = expiring > 0 && `${expiring} banked ${plural(expiring, 'reset expires', 'resets expire')} within 3 days`;
      const now = useNow > 0 && `${useNow} banked ${plural(useNow, 'reset is', 'resets are')} worth using now`;
      const ahead = early > 0 && `${early} ${earlyEngine ? `${ENGINE_WORDS[earlyEngine] ?? earlyEngine} ` : ''}${plural(early, 'account', 'accounts')} got ${plural(early, 'its', 'their')} quota back before the scheduled reset`;
      const parts = [soon, now, ahead].filter((p): p is string => !!p);
      const href = soon || now ? '/accounts?engine=claude' : earlyEngine ? `/accounts?engine=${earlyEngine}` : '/accounts';
      return {
        id, count: Math.max(expiring, useNow, early), tone: expiring > 0 ? 'warning' : 'info', href,
        text: parts[0]!,
        ...(parts.length > 1 ? { detail: parts.slice(1).join(' · ') } : {}),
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
  const failed = ORDER.filter((id) => sourceOf(input, id).status === 'error').map((id) => ({ id, label: SOURCE_LABEL[id] }));
  return { rows, failed, calm: rows.length === 0 && failed.length === 0 };
}

/**
 * Chatty's clear state is stricter than the Overview's: the starters may say "Your
 * Needs-you list is clear" only when at least one signal was actually read. With every
 * signal hidden (no permission, module off) no check ran, so the panel keeps its plain
 * greeting instead of claiming a clear list.
 */
export function startersCalm(state: NeedsYouState, input: NeedsYouInput): boolean {
  return state.calm && ORDER.some((id) => sourceOf(input, id).status === 'ok');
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

/** A banked reset this close to its end is listed (frontend account-state.ts `BANKED_EXPIRY_WARN_MS`). */
export const BANKED_EXPIRY_WARN_MS = 72 * 3_600_000;
/** An off-schedule reset is listed this long (quota-reset-early.ts `EARLY_RESET_SHOW_MS`; frontend needs-you-signals.ts). */
export const EARLY_RESET_SHOW_MS = 24 * 3_600_000;
/** Claude banked resets over `GET /admin/accounts` rows of switched-on engines (needs-you-signals.ts `resetsSignal`). */
export function resetsSignal(rows: readonly unknown[], enabledEngines: readonly string[], now: number) {
  let expiring = 0;
  let useNow = 0;
  const earlyEngines: string[] = [];
  for (const a of rows.map(obj).filter((a) => enabledEngines.includes(String(a.engine)))) {
    const grants = Array.isArray(obj(a.banked_resets).grants) ? (obj(a.banked_resets).grants as unknown[]).map(obj) : [];
    for (const g of grants) {
      const left = typeof g.resets_left === 'number' ? g.resets_left : 0;
      if (left <= 0 || !['usable', 'held', 'pending'].includes(String(g.state))) continue;
      const end = typeof g.ends_at === 'string' ? Date.parse(g.ends_at) : NaN;
      if (Number.isFinite(end) && end > now && end - now <= BANKED_EXPIRY_WARN_MS) expiring += left;
      if (obj(g.advice).state === 'use_now') useNow += 1;
    }
    // A reset before the window's schedule (quota-reset-early.ts), shown for a day.
    const early = obj(a.early_reset);
    const at = typeof early.detected_at === 'string' ? Date.parse(early.detected_at) : NaN;
    if (Number.isFinite(at) && now - at <= EARLY_RESET_SHOW_MS) earlyEngines.push(String(a.engine));
  }
  const engines = [...new Set(earlyEngines)];
  return { expiring, useNow, early: earlyEngines.length, earlyEngine: engines.length === 1 ? engines[0]! : null };
}

// ── Agents (frontend lib/agents/inbox.ts `countNeedsOperator`) ─────────────
/**
 * Listed agents whose server S5 `needs_operator` is set: live and not
 * read-only, or sleeping. No presence fallback and no derivation from prompts
 * or notices; the snapshot row already carries the server's decision.
 */
export function agentsSignal(sessions: readonly unknown[]): number {
  return sessions.filter(needsOperatorListed).length;
}
/** One row of {@link agentsSignal}: listed (sleeping, or live and writable) with `needs_operator` set. */
export function needsOperatorListed(session: unknown): boolean {
  const a = obj(session);
  const listed = a.liveness === 'sleeping' || (a.liveness === 'live' && !a.read_only);
  return listed && a.needs_operator != null;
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
  resets: 'Which Claude accounts hold banked resets, when do they expire, and when should I use them?',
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
