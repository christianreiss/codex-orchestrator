import { describe, expect, it } from 'vitest';
import fixture from '../../fixtures/needs-you-parity.json' with { type: 'json' };
import pageFixture from '../../fixtures/chatty-page-starters.json' with { type: 'json' };
import {
  accessSignal,
  accountsSignal,
  agentsSignal,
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
    const agents = agentsSignal(fixture.agents.sessions);
    const access = accessSignal(fixture.access.hosts, fixture.access.fleet_window, now);
    const runner = runnerSignal(fixture.runner, fixture.enabled_engines);
    const accounts = accountsSignal(fixture.accounts, fixture.enabled_engines, fixture.can_login, now);
    const resets = resetsSignal(fixture.accounts, fixture.enabled_engines, now);
    expect({ agents, access, runner, accounts, resets }).toEqual({
      agents: fixture.expected.agents,
      access: fixture.expected.access,
      runner: fixture.expected.runner,
      accounts: fixture.expected.accounts,
      resets: fixture.expected.resets,
    });
    const state = needsYou({
      approvals: ok(fixture.approvals),
      agents: ok(agents),
      access: ok(access),
      runner: ok(runner),
      accounts: ok(accounts),
      resets: ok(resets),
      stops: ok(fixture.stops),
    });
    expect(state.rows).toEqual(fixture.expected.rows);
    // Starters carry the Overview's own sentence and count, plus a prompt; no tool names.
    const starters = needsYouStarters(state);
    expect(starters.map((s) => [s.id, s.count, s.label])).toEqual(fixture.expected.rows.map((r) => [r.id, r.count, r.text]));
    for (const starter of starters) expect(starter.prompt).not.toMatch(/\b[a-z]+_[a-z_]+\b/);
  });

  it('hides zero and unreadable signals, names failed ones and is calm only when everything answered', () => {
    const quiet: NeedsYouInput = {
      approvals: ok(0), agents: ok(0), access: ok({ windows: 0, fleetUntil: null }), runner: ok(0),
      accounts: ok({ attention: 0, renew: null }), stops: ok(0),
    };
    expect(needsYou(quiet)).toEqual({ rows: [], failed: [], calm: true });
    const partial = needsYou({ ...quiet, agents: { status: 'hidden' }, runner: { status: 'error' }, stops: ok(2) });
    expect(partial.rows.map((r) => r.id)).toEqual(['stops']);
    expect(partial.failed).toEqual([{ id: 'runner', label: 'verification runner' }]);
    expect(partial.calm).toBe(false);
  });

  it('lets the starters call the list clear only when at least one signal was read', () => {
    const hidden = { status: 'hidden' as const };
    const none: NeedsYouInput = { approvals: hidden, agents: hidden, access: hidden, runner: hidden, accounts: hidden, stops: hidden };
    expect(needsYou(none).calm).toBe(true); // the Overview's rule
    expect(startersCalm(needsYou(none), none)).toBe(false);
    const one: NeedsYouInput = { ...none, stops: ok(0) };
    expect(startersCalm(needsYou(one), one)).toBe(true);
  });

  it('counts the fleet-wide access window and the single account to renew like the Overview', () => {
    const fleetOpen = accessSignal([], { open: true, until: '2026-11-29T15:00:00.000Z' }, now);
    expect(needsYou({ ...emptyInput(), access: ok(fleetOpen) }).rows[0]).toMatchObject({ id: 'access', count: 1, tone: 'danger', text: 'Fleet-wide temporary access is open' });
    const renew = accountsSignal([fixture.accounts[3]], ['claude'], true, now);
    expect(renew).toEqual({ attention: 1, renew: 4 });
    expect(needsYou({ ...emptyInput(), accounts: ok(renew) }).rows[0]!.href).toBe('/accounts?login=4');
    expect(accountsSignal([fixture.accounts[3]], ['claude'], false, now).renew).toBeNull();
  });

  it('does not list an account for being near quota, and lists banked resets from 10 days before they end', () => {
    // codex 1 is at 90 % and the only codex account: full, but nobody is waited on.
    const full = accountsSignal([fixture.accounts[0]], ['codex'], true, now);
    expect(full).toEqual({ attention: 0, renew: null });
    expect(needsYou({ ...emptyInput(), accounts: ok(full) })).toEqual({ rows: [], failed: [], calm: true });
    const grant = (ends_at: string) => [{ engine: 'claude', banked_resets: { grants: [{ state: 'usable', resets_left: 1, ends_at }] } }];
    expect(resetsSignal(grant('2026-12-09T14:00:00.000Z'), ['claude'], now)).toMatchObject({ expiring: 1, firstExpiry: '2026-12-09T14:00:00.000Z' });
    expect(resetsSignal(grant('2026-12-09T14:00:00.001Z'), ['claude'], now)).toMatchObject({ expiring: 0, firstExpiry: null });
  });

  it('never lists an account for its quota reserve', () => {
    // At 75 % with a 20-point reserve: the pool score (95) is at the ceiling, the account only kept for the operator.
    const reserved = { ...fixture.accounts[0], pool: { ...(fixture.accounts[0] as { pool?: object }).pool, score: 95, used: 75, reserve_percent: 20 }, reserve_percent: 20 };
    const signal = accountsSignal([reserved], ['codex'], true, now);
    expect(signal).toEqual({ attention: 0, renew: null });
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
    approvals: { status: 'hidden' }, agents: { status: 'hidden' }, access: { status: 'hidden' }, runner: { status: 'hidden' },
    accounts: { status: 'hidden' }, stops: { status: 'hidden' },
  };
}
