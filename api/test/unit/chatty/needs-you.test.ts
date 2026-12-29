import { describe, expect, it } from 'vitest';
import fixture from '../../fixtures/needs-you-parity.json' with { type: 'json' };
import pageFixture from '../../fixtures/chatty-page-starters.json' with { type: 'json' };
import {
  accountsSignal,
  agentsSignal,
  approvalsSignal,
  keysSignal,
  needsYou,
  needsYouStarters,
  pageStarters,
  resetsSignal,
  runnerSignal,
  startersCalm,
  type NeedsYouInput,
} from '../../../src/services/chatty/needs-you.js';

const ok = <T>(value: T) => ({ status: 'ok' as const, value });
const now = Date.parse(fixture.now);

describe('Chatty starters: the Overview Needs-you rules on the server', () => {
  it('derives the same counts and rows as the console from the shared parity fixture', () => {
    const approvals = approvalsSignal(fixture.approvals.requests, now);
    expect(approvals).toBe(fixture.expected.approvals);
    const agents = agentsSignal(fixture.agents.sessions);
    const runner = runnerSignal(fixture.runner, fixture.enabled_engines);
    const accounts = accountsSignal(fixture.accounts, fixture.enabled_engines, fixture.can_login, now);
    const resets = resetsSignal(fixture.accounts, fixture.enabled_engines);
    const keys = keysSignal(fixture.keys, now);
    expect({ agents, runner, accounts, keys, resets }).toEqual({
      agents: fixture.expected.agents,
      runner: fixture.expected.runner,
      accounts: fixture.expected.accounts,
      keys: fixture.expected.keys,
      resets: fixture.expected.resets,
    });
    const state = needsYou({
      approvals: ok(approvals),
      agents: ok(agents),
      runner: ok(runner),
      accounts: ok(accounts),
      keys: ok(keys),
      resets: ok(resets),
      stops: ok(fixture.stops),
      freshStarts: ok(fixture.fresh_starts),
      wakes: ok(fixture.wakes),
      questions: ok(fixture.questions), keyRequests: ok(fixture.key_requests),
    });
    expect(state.rows).toEqual(fixture.expected.rows);
    // Starters carry the Overview's own sentence and count, plus a prompt; no tool names.
    const starters = needsYouStarters(state);
    expect(starters.map((s) => [s.id, s.count, s.label])).toEqual(fixture.expected.rows.map((r) => [r.id, r.count, r.text]));
    for (const starter of starters) expect(starter.prompt).not.toMatch(/\b[a-z]+_[a-z_]+\b/);
    // D-8: what this role may not act on is a notice, and Chatty offers no starter for it.
    const limited = needsYou({
      approvals: ok(approvals), agents: ok(agents), runner: ok(runner), accounts: ok(accounts), keys: ok(keys), resets: ok(resets), stops: ok(fixture.stops),
      freshStarts: ok(fixture.fresh_starts), wakes: ok(fixture.wakes), questions: ok(fixture.questions), keyRequests: ok(fixture.key_requests), act: fixture.without_action.act,
    });
    expect(limited.rows.map((r) => r.id)).toEqual(fixture.without_action.rows);
    expect(limited.notices).toEqual(fixture.without_action.notices);
    expect(needsYouStarters(limited).map((s) => s.id)).toEqual(fixture.without_action.rows);
  });

  it('lists fresh-start approvals and stuck wake-ups like the Overview, and hides them when not readable (D-12)', () => {
    const hidden = { status: 'hidden' } as const;
    const base: NeedsYouInput = { approvals: hidden, agents: hidden, runner: hidden, accounts: hidden, stops: ok(0) };
    const state = needsYou({ ...base, freshStarts: ok(1), wakes: ok(2) });
    expect(state.rows.map((r) => [r.id, r.count, r.href, r.text])).toEqual([
      ['freshStarts', 1, '/agent-messaging?view=deliveries&needs=fresh_start', '1 work item waits for a fresh-start approval'],
      ['wakes', 2, '/schedules', '2 wake-ups are stuck until you act'],
    ]);
    expect(needsYouStarters(state).map((s) => s.prompt)).toEqual([
      'Which work items wait for a fresh-start approval, and what does approving one do?',
      'Which wake-ups are stuck, and what do I need to change?',
    ]);
    expect(needsYou({ ...base, freshStarts: hidden, wakes: hidden }).calm).toBe(true);
    expect(needsYou({ ...base, wakes: { status: 'error' } }).failed).toEqual([{ id: 'wakes', label: 'wake-ups' }]);
  });
  it('lists board questions waiting for the operator right after the agents, and hides them when not readable (N5)', () => {
    const hidden = { status: 'hidden' } as const;
    const base: NeedsYouInput = { approvals: hidden, agents: ok(1), runner: hidden, accounts: hidden, stops: ok(0) };
    const state = needsYou({ ...base, questions: ok(1) });
    expect(state.rows.map((r) => [r.id, r.count, r.href, r.text, r.tone])).toEqual([
      ['agents', 1, '/agents', '1 agent needs you', 'warning'],
      ['questions', 1, '/project-questions', '1 question waits for your answer', 'warning'],
    ]);
    expect(needsYouStarters(state)[1]!.prompt).toBe('Which project questions wait for my answer, and what do they ask?');
    expect(needsYou({ ...base, questions: ok(0) }).rows.map((r) => r.id)).toEqual(['agents']);
    expect(needsYou({ ...base, questions: { status: 'error' } }).failed).toEqual([{ id: 'questions', label: 'project questions' }]);
    expect(needsYou({ ...base, questions: ok(2), act: { questions: false } }).notices).toEqual([
      { id: 'questions', text: "2 questions wait for an operator's answer", href: '/project-questions' },
    ]);
  });

  it('hides zero and unreadable signals, names failed ones and is calm only when everything answered', () => {
    const quiet: NeedsYouInput = {
      approvals: ok(0), agents: ok(0), runner: ok('ready'),
      accounts: ok({ attention: 0, renew: null }), stops: ok(0),
    };
    expect(needsYou(quiet)).toEqual({ rows: [], notices: [], failed: [], calm: true });
    const partial = needsYou({ ...quiet, agents: { status: 'hidden' }, runner: { status: 'error' }, stops: ok(2) });
    expect(partial.rows.map((r) => r.id)).toEqual(['stops']);
    expect(partial.failed).toEqual([{ id: 'runner', label: 'the credential runner' }]);
    expect(partial.calm).toBe(false);
  });

  it('lets the starters call the list clear only when at least one signal was read', () => {
    const hidden = { status: 'hidden' as const };
    const none: NeedsYouInput = { approvals: hidden, agents: hidden, runner: hidden, accounts: hidden, stops: hidden };
    expect(needsYou(none).calm).toBe(true); // the Overview's rule
    expect(startersCalm(needsYou(none), none)).toBe(false);
    const one: NeedsYouInput = { ...none, stops: ok(0) };
    expect(startersCalm(needsYou(one), one)).toBe(true);
  });

  it('never lists open access (it closes by itself, C1) and counts the single account to renew like the Overview', () => {
    expect(needsYou(emptyInput()).rows.map((row) => row.id)).not.toContain('access');
    const renew = accountsSignal([fixture.accounts[3]], ['claude'], true, now);
    expect(renew).toEqual({ attention: 1, renew: 4, engine: 'claude' });
    expect(needsYou({ ...emptyInput(), accounts: ok(renew) }).rows[0]!.href).toBe('/accounts?login=4');
    expect(accountsSignal([fixture.accounts[3]], ['claude'], false, now).renew).toBeNull();
  });

  it('does not list an account for being near quota, and counts banked resets only on the advice to use them', () => {
    // codex 1 is at 90 % and the only codex account: full, but nobody is waited on.
    const full = accountsSignal([fixture.accounts[0]], ['codex'], true, now);
    expect(full).toEqual({ attention: 0, renew: null, engine: null });
    expect(needsYou({ ...emptyInput(), accounts: ok(full) })).toEqual({ rows: [], notices: [], failed: [], calm: true });
    const grant = (advice?: string) => [{ engine: 'claude', banked_resets: { grants: [{ state: 'usable', resets_left: 1, ends_at: '2026-11-30T14:00:00.000Z', ...(advice ? { advice: { state: advice } } : {}) }] } }];
    // Ending tomorrow is no task by itself (D-11): only use_now and window count.
    expect(resetsSignal(grant(), ['claude'])).toEqual({ useNow: 0, inWindow: 0 });
    expect(resetsSignal(grant('hold'), ['claude'])).toEqual({ useNow: 0, inWindow: 0 });
    expect(resetsSignal(grant('expires_unused'), ['claude'])).toEqual({ useNow: 0, inWindow: 0 });
    expect(resetsSignal(grant('use_now'), ['claude'])).toEqual({ useNow: 1, inWindow: 0 });
    expect(resetsSignal(grant('window'), ['claude'])).toEqual({ useNow: 0, inWindow: 1 });
  });

  it('names the credential check only when the service cannot check, never per engine (D-9)', () => {
    const runner = { configured: true, ready: true, engines: { codex: { state: 'fail' } } };
    expect(runnerSignal(runner, ['codex'])).toBe('ready');
    expect(runnerSignal({ ...runner, ready: false }, ['codex'])).toBe('unavailable');
    expect(runnerSignal({ ...runner, configured: false }, ['codex'])).toBe('unconfigured');
    expect(runnerSignal(null, ['codex'])).toBe('none');
    expect(runnerSignal({ ...runner, ready: false }, [])).toBe('ready');
    expect(needsYou({ ...emptyInput(), runner: ok('unavailable') }).rows[0]).toMatchObject({ tone: 'danger', count: 1 });
    expect(needsYou({ ...emptyInput(), runner: ok('unconfigured') }).rows).toEqual([]);
  });

  it('never lists an account for its quota reserve', () => {
    // At 75 % with a 20-point reserve: the pool score (95) is at the ceiling, the account only kept for the operator.
    const reserved = { ...fixture.accounts[0], pool: { ...(fixture.accounts[0] as { pool?: object }).pool, score: 95, used: 75, reserve_percent: 20 }, reserve_percent: 20 };
    const signal = accountsSignal([reserved], ['codex'], true, now);
    expect(signal).toEqual({ attention: 0, renew: null, engine: null });
    expect(needsYou({ ...emptyInput(), accounts: ok(signal) }).rows).toEqual([]);
  });

  it('offers page starters by context kind and page', () => {
    expect(pageStarters('hosts', 'host').map((s) => s.label)).toContain("Explain this host's current state");
    expect(pageStarters('workflows', 'workflow_run').length).toBeGreaterThan(0);
    expect(pageStarters('accounts', undefined)[0]!.prompt).toBe('How much quota is left on each engine?');
  });

  it('offers the page questions the console falls back to (shared fixture)', () => {
    for (const { page, kind, questions } of pageFixture.cases as Array<{ page: string; kind?: string; questions: string[] }>)
      expect({ page, kind, questions: pageStarters(page, kind).map((s) => s.prompt) }).toEqual({ page, kind, questions });
  });
});

function emptyInput(): NeedsYouInput {
  return {
    approvals: { status: 'hidden' }, agents: { status: 'hidden' }, runner: { status: 'hidden' },
    accounts: { status: 'hidden' }, stops: { status: 'hidden' },
  };
}
