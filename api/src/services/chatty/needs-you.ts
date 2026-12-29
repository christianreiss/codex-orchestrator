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
import { loginEndsAt } from '../login-expiry.js';
import { actionableRequestCount, type AccessRequestFacts } from '../access-request-rule.js';
import type { Capability } from '../../security/capabilities.js';

export type NeedsYouId = 'approvals' | 'agents' | 'questions' | 'keyRequests' | 'freshStarts' | 'runner' | 'accounts' | 'keys' | 'resets' | 'stops' | 'wakes';
export type Source<T> = { status: 'hidden' } | { status: 'error' } | { status: 'ok'; value: T };
export interface NeedsYouInput {
  approvals: Source<number>;
  agents: Source<number>;
  /**
   * Board questions and decision points waiting for this operator's answer (the board inbox's
   * `counts.waiting_for_you`, design D8 / coordinator decision N5). Absent: hidden (no
   * `projects.participate`, or the board module is off).
   */
  questions?: Source<number>;
  /** App keys agents ask for (`GET /admin/api-key-requests`): an agent waits for each. Absent: hidden. */
  keyRequests?: Source<number>;
  /** Whether the credential check service runs: `ready`, `unavailable`, `unconfigured` or `none`. */
  runner: Source<RunnerHealth>;
  /** Accounts whose login needs attention; near quota is not counted (owner decision 2026-12-04). */
  /** `engine`: the first listed engine in Accounts tab order, the tab the row opens. */
  accounts: Source<{ attention: number; renew?: number | null; engine?: string | null }>;
  /** App keys whose requests this server refuses, and the name when it is only one. Absent: hidden. */
  keys?: Source<{ refused: number; name: string | null }>;
  /** Claude banked resets of switched-on engines the server advises spending: now, or in a recommended window. Absent: hidden. */
  resets?: Source<{ useNow: number; inWindow: number }>;
  stops: Source<number>;
  /** Work waiting for an operator's one fresh-start approval (`countNeedsFreshStart`). Absent: hidden. */
  freshStarts?: Source<number>;
  /** Wake-ups stuck until an operator acts (`scheduleNeedsOperator`, D-12). Absent: hidden. */
  wakes?: Source<number>;
  /** Whether this operator may act on each signal (`NEEDS_YOU_ACTION`); `false` makes it a neutral notice (D-8). Absent: may act. */
  act?: Partial<Record<NeedsYouId, boolean>>;
}

/** The capability that acts on each signal (D-8), as the console's needs-you.ts. */
export const NEEDS_YOU_ACTION: Record<NeedsYouId, Capability> = {
  approvals: 'hosts.activate_insecure',
  agents: 'agent_portal.manage',
  questions: 'projects.participate',
  keyRequests: 'keys.manage',
  freshStarts: 'agent_messaging.manage',
  runner: 'settings.manage',
  accounts: 'auth.login',
  keys: 'keys.manage',
  resets: 'auth.login',
  stops: 'agent_messaging.manage',
  wakes: 'agent_messaging.manage',
};
export interface NeedsYouNotice {
  id: NeedsYouId;
  text: string;
  href: string;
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
  /** What waits on an operator who may act when this one may not (D-8): no starter, never counted. */
  notices: NeedsYouNotice[];
  failed: { id: NeedsYouId; label: string }[];
  calm: boolean;
}

export const NEEDS_YOU_LIMIT = 11;
const ORDER: readonly NeedsYouId[] = ['approvals', 'agents', 'questions', 'keyRequests', 'freshStarts', 'runner', 'accounts', 'keys', 'resets', 'stops', 'wakes'];
const SOURCE_LABEL: Record<NeedsYouId, string> = {
  approvals: 'access requests',
  agents: 'waiting agents',
  questions: 'project questions',
  keyRequests: 'key requests',
  runner: 'the credential runner',
  accounts: 'accounts',
  keys: 'app keys',
  resets: 'banked resets',
  stops: 'stopped sessions',
  freshStarts: 'fresh-start approvals',
  wakes: 'wake-ups',
};
const plural = (count: number, one: string, many: string) => (count === 1 ? one : many);
const HIDDEN: Source<never> = { status: 'hidden' };
const sourceOf = (input: NeedsYouInput, id: NeedsYouId): Source<unknown> => input[id] ?? HIDDEN;

function row(id: NeedsYouId, input: NeedsYouInput): NeedsYouRow | null {
  switch (id) {
    case 'approvals': {
      const s = input.approvals;
      if (s.status !== 'ok' || s.value <= 0) return null;
      const n = s.value;
      return { id, count: n, tone: 'warning', href: '/hosts?insecure=1', text: `${n} ${plural(n, 'host is', 'hosts are')} asking for access` };
    }
    case 'agents': {
      const s = input.agents;
      if (s.status !== 'ok' || s.value <= 0) return null;
      const n = s.value;
      return { id, count: n, tone: 'warning', href: '/agents', text: `${n} ${plural(n, 'agent needs', 'agents need')} you` };
    }
    case 'questions': {
      const s = input.questions ?? HIDDEN;
      if (s.status !== 'ok' || s.value <= 0) return null;
      const n = s.value;
      return { id, count: n, tone: 'warning', href: '/project-questions', text: `${n} ${plural(n, 'question waits', 'questions wait')} for your answer` };
    }
    case 'keyRequests': {
      const s = input.keyRequests ?? HIDDEN;
      if (s.status !== 'ok' || s.value <= 0) return null;
      const n = s.value;
      return { id, count: n, tone: 'warning', href: '/api-keys', text: `${n} ${plural(n, 'agent asks', 'agents ask')} for an API key` };
    }
    case 'runner': {
      const s = input.runner;
      // Only a configured check that cannot run waits on someone; not configured stays calm.
      if (s.status !== 'ok' || s.value !== 'unavailable') return null;
      return { id, count: 1, tone: 'danger', href: '/dashboard#runner', text: 'The credential check cannot run: new credentials cannot be stored' };
    }
    case 'accounts': {
      const s = input.accounts;
      if (s.status !== 'ok' || s.value.attention <= 0) return null;
      const { attention: n, renew, engine = null } = s.value;
      const single = n === 1 && typeof renew === 'number' && Number.isInteger(renew) && renew > 0;
      const href = single ? `/accounts?login=${renew}` : engine ? `/accounts?engine=${engine}` : '/accounts';
      return { id, count: n, tone: 'danger', href, text: `${n} account ${plural(n, 'sign-in needs', 'sign-ins need')} attention` };
    }
    case 'keys': {
      const s = input.keys ?? HIDDEN;
      if (s.status !== 'ok' || s.value.refused <= 0) return null;
      const { refused: n, name } = s.value;
      return { id, count: n, tone: 'danger', href: '/api-keys', text: n === 1 && name ? `Requests with the app key ${name} are refused` : `Requests with ${n} app ${plural(n, 'key', 'keys')} are refused` };
    }
    case 'resets': {
      const s = input.resets ?? HIDDEN;
      if (s.status !== 'ok') return null;
      const { useNow, inWindow } = s.value;
      if (useNow <= 0 && inWindow <= 0) return null;
      const now = useNow > 0 && `${useNow} banked ${plural(useNow, 'reset is', 'resets are')} worth using now`;
      const later = inWindow > 0 && `${inWindow} banked ${plural(inWindow, 'reset is', 'resets are')} worth using in ${plural(inWindow, 'its', 'their')} window`;
      const parts = [now, later].filter((p): p is string => !!p);
      return {
        id, count: useNow + inWindow, tone: 'warning', href: '/accounts?engine=claude',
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
    case 'freshStarts': {
      const s = input.freshStarts ?? HIDDEN;
      if (s.status !== 'ok' || s.value <= 0) return null;
      const n = s.value;
      return { id, count: n, tone: 'warning', href: '/agent-messaging?view=deliveries&needs=fresh_start', text: `${n} work ${plural(n, 'item waits', 'items wait')} for a fresh-start approval` };
    }
    case 'wakes': {
      const s = input.wakes ?? HIDDEN;
      if (s.status !== 'ok' || s.value <= 0) return null;
      const n = s.value;
      return { id, count: n, tone: 'warning', href: '/schedules', text: `${n} ${plural(n, 'wake-up is', 'wake-ups are')} stuck until you act` };
    }
  }
}

function noticeText(entry: NeedsYouRow): string {
  const n = entry.count;
  switch (entry.id) {
    case 'approvals': return `${n} ${plural(n, 'host is', 'hosts are')} asking an operator for access`;
    case 'agents': return `${n} ${plural(n, 'agent is', 'agents are')} waiting for an operator`;
    case 'questions': return `${n} ${plural(n, 'question waits', 'questions wait')} for an operator's answer`;
    case 'keyRequests': return `${n} API key ${plural(n, 'request waits', 'requests wait')} for an operator`;
    case 'runner': return 'The credential check cannot run until an operator fixes it';
    case 'accounts': return `${n} account ${plural(n, 'sign-in waits', 'sign-ins wait')} for an operator`;
    case 'keys': return `${n} app ${plural(n, 'key', 'keys')} with refused requests ${plural(n, 'waits', 'wait')} for an operator`;
    case 'resets': return `${n} banked ${plural(n, 'reset waits', 'resets wait')} for an operator to use ${plural(n, 'it', 'them')}`;
    case 'stops': return `${n} ${plural(n, 'session stopped', 'sessions stopped')} at a usage limit ${plural(n, 'waits', 'wait')} for an operator`;
    case 'freshStarts': return `${n} work ${plural(n, 'item waits', 'items wait')} for an operator's fresh-start approval`;
    case 'wakes': return `${n} ${plural(n, 'wake-up waits', 'wake-ups wait')} for an operator`;
  }
}

export function needsYou(input: NeedsYouInput): NeedsYouState {
  const waiting = ORDER.map((id) => row(id, input)).filter((r): r is NeedsYouRow => r !== null);
  const mayAct = (r: NeedsYouRow) => input.act?.[r.id] !== false;
  const rows = waiting.filter(mayAct).slice(0, NEEDS_YOU_LIMIT);
  const notices = waiting.filter((r) => !mayAct(r)).map((r) => ({ id: r.id, text: noticeText(r), href: r.href }));
  const failed = ORDER.filter((id) => sourceOf(input, id).status === 'error').map((id) => ({ id, label: SOURCE_LABEL[id] }));
  return { rows, notices, failed, calm: rows.length === 0 && failed.length === 0 };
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

// ── Access requests (hosts/access-requests.ts) ──────────────────────────────
/** `GET /admin/insecure-approvals/pending` rows that wait on the operator: pending, the host still polling, not expired. */
export function approvalsSignal(requests: readonly AccessRequestFacts[], now: number): number {
  return actionableRequestCount(requests, now);
}

// ── Accounts (account-state.ts) ─────────────────────────────────────────────
type Row = Record<string, unknown>;
const obj = (value: unknown): Row => (value && typeof value === 'object' ? (value as Row) : {});
function loginHealthOf(a: Row, now: number): string {
  if (typeof a.login_health === 'string') return a.login_health;
  if (a.refresh_state === 'login_required') return 'rejected';
  if (a.verification_state === 'failed') return 'failed';
  if (a.verification_state !== 'verified') return 'pending';
  const expires = typeof a.access_expires_at === 'string' ? Date.parse(a.access_expires_at) : NaN;
  return Number.isFinite(expires) && expires <= now ? 'unchecked' : 'ok';
}
/** account-view.ts `needsAttention`: an account being removed is no task. */
const ACCOUNT_TAB_ORDER = ['codex', 'claude', 'grok', 'kimi'] as const;
const needsAttention = (a: Row, now: number) => a.state !== 'removing' && ['rejected', 'failed'].includes(loginHealthOf(a, now));
/** The console's `accountExpiry`: a working sign-in that ends for good within 3 days. */
const endsSoon = (a: Row, now: number) => a.state !== 'removing' && typeof a.refresh_expires_at === 'string' && loginEndsAt(a.refresh_expires_at, now) !== null;
const loginNeedsRenewal = (a: Row, now: number) => loginHealthOf(a, now) === 'rejected';
/**
 * The Overview's accounts signal over `GET /admin/accounts` rows of switched-on engines: accounts
 * whose login needs attention. Near quota is not counted (owner decision 2026-12-04): a full account
 * waits on its reset, not on a person.
 */
export function accountsSignal(rows: readonly unknown[], enabledEngines: readonly string[], canLogin: boolean, now: number) {
  const listed = rows.map(obj).filter((a) => enabledEngines.includes(String(a.engine)) && (needsAttention(a, now) || endsSoon(a, now)));
  const renew = listed.length === 1 && (loginNeedsRenewal(listed[0]!, now) || endsSoon(listed[0]!, now)) && canLogin ? Number(listed[0]!.id) : null;
  // Accounts tab order is the fleet's engine order (frontend constants/engines.ts `ENGINES`).
  const engine = ACCOUNT_TAB_ORDER.find((candidate) => listed.some((a) => a.engine === candidate)) ?? null;
  return { attention: listed.length, renew, engine };
}

/**
 * Claude banked resets over `GET /admin/accounts` rows of switched-on engines (needs-you-signals.ts
 * `resetsSignal`): resets the server advises spending now (`use_now`) or in a window (`window`).
 * An expiry alone is not counted (operator decision D-11, 2026-12-14).
 */
export function resetsSignal(rows: readonly unknown[], enabledEngines: readonly string[]) {
  let useNow = 0;
  let inWindow = 0;
  for (const a of rows.map(obj).filter((a) => enabledEngines.includes(String(a.engine)))) {
    const grants = Array.isArray(obj(a.banked_resets).grants) ? (obj(a.banked_resets).grants as unknown[]).map(obj) : [];
    for (const g of grants) {
      const left = typeof g.resets_left === 'number' ? g.resets_left : 0;
      if (left <= 0 || !['usable', 'held', 'pending'].includes(String(g.state))) continue;
      const advice = obj(g.advice).state;
      if (advice === 'use_now') useNow += left;
      else if (advice === 'window') inWindow += left;
    }
  }
  return { useNow, inWindow };
}

// ── App keys (api-keys/key-refusals.ts `keysSignal`) ────────────────────────
/**
 * App keys over `GET /admin/{openai|claude|grok|kimi}/keys` rows whose requests this server refuses
 * (`refusal`). A key that is off or expired is refused on purpose and waits for nobody.
 */
export function keysSignal(rows: readonly unknown[], now: number): { refused: number; name: string | null } {
  const refused = rows.map(obj).filter((key) => key.refusal && key.is_active && !(typeof key.expires_at === 'string' && Date.parse(key.expires_at) <= now));
  return { refused: refused.length, name: refused.length === 1 ? String(refused[0]!.name) : null };
}

// ── Agents (frontend lib/agents/inbox.ts `countNeedsOperator`) ─────────────
/**
 * Listed agents whose server S5 `needs_operator` is set: live and not
 * read-only, or sleeping; a question only while the operator can answer it
 * now (operator decision D-13). No presence fallback and no derivation from
 * prompts or notices; the snapshot row already carries the server's decision.
 */
export function agentsSignal(sessions: readonly unknown[]): number {
  return sessions.filter(needsOperatorListed).length;
}
/**
 * Console `questionAnswerable` (agents/liveness.ts `isQueueable`): sleeping wakes on the answer, a
 * ready receiver takes it, a busy agent whose receiver holds messages takes a typed answer unless
 * the question is buttons-only. A paused agent cannot be answered now.
 */
export function questionAnswerable(session: unknown): boolean {
  const a = obj(session);
  if (a.liveness === 'sleeping') return true;
  if (a.liveness !== 'live' || a.read_only) return false;
  if (a.relay_ready === true) return true;
  const receiver = a.receiver && typeof a.receiver === 'object' ? obj(a.receiver) : null;
  if (!receiver || receiver.failure) return false;
  const sources = Array.isArray(receiver.sources) ? receiver.sources.map(obj) : null;
  const holds = sources === null || sources.some((s) => s.source === 'portal');
  return holds && obj(a.needs_operator).answer_mode !== 'buttons';
}
/** One row of {@link agentsSignal}: listed (sleeping, or live and writable) with `needs_operator` set; a question only while answerable. */
export function needsOperatorListed(session: unknown): boolean {
  const a = obj(session);
  const listed = a.liveness === 'sleeping' || (a.liveness === 'live' && !a.read_only);
  if (!listed || a.needs_operator == null) return false;
  return obj(a.needs_operator).kind !== 'question' || questionAnswerable(a);
}

// ── Runner (dashboard/runner-state.ts `runnerHealth`) ───────────────────────
export type RunnerHealth = 'ready' | 'unavailable' | 'unconfigured' | 'none';
/**
 * Whether the credential check service runs (operator decision D-9): not configured, or configured
 * but unable to run, blocks storing every new credential. An engine's failed check is the accounts
 * row's business (it fails that account's verification). No engine switched on: nothing is stored.
 */
export function runnerSignal(runner: unknown, enabledEngines: readonly string[]): RunnerHealth {
  if (!enabledEngines.length) return 'ready';
  const r = runner && typeof runner === 'object' ? (runner as Row) : null;
  return !r ? 'none' : !r.configured ? 'unconfigured' : r.ready ? 'ready' : 'unavailable';
}

// ── Starters ────────────────────────────────────────────────────────────────
/** What a starter sends: an ordinary question about the row's subject, answered from live reads. */
const PROMPTS: Record<NeedsYouId, string> = {
  approvals: 'Which hosts are asking for access, and what should I check before allowing them?',
  agents: 'Which agents need me, and for what?',
  questions: 'Which project questions wait for my answer, and what do they ask?',
  keyRequests: 'Which agents ask for an API key, and what for?',
  runner: 'Why can the credential check not run, and how do I fix it?',
  accounts: 'Which account sign-ins need attention, and what should I do about it?',
  keys: 'Which app keys get refused requests, why, and what do I need to change?',
  resets: 'Which Claude banked resets are worth using now or in their window, and how do I use them?',
  stops: 'Which sessions stopped at a usage limit, and can they resume?',
  freshStarts: 'Which work items wait for a fresh-start approval, and what does approving one do?',
  wakes: 'Which wake-ups are stuck, and what do I need to change?',
};
export interface NeedsYouStarter {
  id: NeedsYouId;
  /** The Overview's own sentence, so the two read the same (DESIGN.md, Overview: "Needs you"). */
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
    case 'accounts': return [q('How much quota is left on each engine?'), q('Which accounts need a new sign-in?')];
    case 'workflows': return [q('Which workflow runs need attention?')];
    case 'settings': return [q("What do Chatty's settings control?")];
    case 'agents': return [q('Which agents need me?')];
    default: return [q('How much quota is left on each engine?'), q('What changed in the fleet today?')];
  }
}
