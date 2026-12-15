import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { CORRECTION_RULE, EVIDENCE_LANES, TRANSITIONS, evidenceTemplate } from '../../../../src/services/board/templates/evidence.js';
import { boardTemplate } from '../../../../src/services/board/templates/index.js';
import { currentAcceptance, currentQa, currentRelease, verificationState } from '../../../../src/services/board/evidence.js';
import type { BoardActor } from '../../../../src/services/board/principal.js';
import type { FieldError } from '../../../../src/services/board/errors.js';
import { actors, card, snapshot } from './fixtures.js';

/**
 * The evidence template's rules, judged on owner snapshots: every rule with
 * each of its missing requirements, the roles, corrections, cycles and the
 * moves offered as allowed actions. Synthetic data only.
 */
const now = '2026-12-15T10:00:00.000Z';
const at = (seconds: number) => new Date(Date.parse(now) + seconds * 1000).toISOString();

function evidenceBoard() {
  const boardId = randomUUID();
  const board = {
    id: boardId, projectId: 1, slug: 'default', title: 'Evidence', template: 'evidence', preset: null, nextCardNumber: 1,
    leaseTtlSeconds: null, disconnectGraceSeconds: null, revision: 1, sourceKind: null, sourceId: null, archivedAt: null,
    createdAt: now, updatedAt: now,
  };
  const lanes = evidenceTemplate.seedColumns(null);
  const ids = new Map(lanes.map((lane) => [lane.key, randomUUID()]));
  const columns = lanes.map((lane, index) => ({
    id: ids.get(lane.key)!, boardId, projectId: 1, columnKey: lane.key, title: lane.title, meaning: lane.meaning, position: index,
    kind: lane.kind, wipLimit: null, allowedRoles: null, defaultNextColumnId: lane.next ? ids.get(lane.next)! : null, color: null,
    userWritable: lane.userWritable ? 1 : 0, templateLocked: 1, createdAt: now, updatedAt: now,
  }));
  return { board, columns, lane: (key: string) => columns.find((column) => column.columnKey === key)! };
}

type Seed = ReturnType<typeof evidenceBoard>;
type CardSeed = ReturnType<typeof card>;
/** The id and cycle the evidence lookups read. */
const version = (subject: CardSeed) => ({ id: subject.id, cycle: subject.cycle as number });

let evidenceSeconds = 0;
/** An evidence row of the card's cycle (or the given one). */
function ev(subject: CardSeed, kind: string, extra: Record<string, unknown> = {}) {
  return {
    id: randomUUID(), boardId: subject.boardId, cardId: subject.id, cycle: subject.cycle, kind, result: null, verificationKind: null,
    basis: null, version: null, checkedRef: null, releaseId: null, questionId: null, messageId: null, body: 'Synthetic evidence',
    createdById: 'agent:a', channel: 'mcp', createdAt: at(++evidenceSeconds), ...extra,
  };
}

/** A card with everything `start` and `done` need. */
const ready = (seed: Seed, lane: string, extra: Record<string, unknown> = {}) =>
  card(seed.board.id, seed.lane(lane).id, 1, { cardType: 'bug', problem: 'It breaks', goal: 'It works', solution: 'Fixed it', solutionCycle: 1, ...extra });

function judge(seed: Seed, subject: CardSeed, evidence: unknown[], to: string, options: { actor?: BoardActor; params?: Record<string, unknown>; correction?: boolean } = {}) {
  const view = snapshot({ boardBoards: [seed.board], boardColumns: seed.columns, boardCards: [subject], boardEvidence: evidence });
  return evidenceTemplate.evaluate({
    view,
    board: view.table('boardBoards').get(seed.board.id)!,
    card: view.table('boardCards').get(subject.id)!,
    column: view.table('boardColumns').get(subject.columnId)!,
    to,
    params: options.params ?? {},
    actor: options.actor ?? actors.agent,
    leaseRole: null,
    correction: options.correction ?? false,
  });
}

function offered(seed: Seed, subject: CardSeed, evidence: unknown[], actor: BoardActor) {
  const view = snapshot({ boardBoards: [seed.board], boardColumns: seed.columns, boardCards: [subject], boardEvidence: evidence });
  return evidenceTemplate.list({
    view,
    board: view.table('boardBoards').get(seed.board.id)!,
    card: view.table('boardCards').get(subject.id)!,
    column: view.table('boardColumns').get(subject.columnId)!,
    actor,
    leaseRole: null,
  });
}

const fields = (missing: FieldError[]) => missing.map((error) => error.field);
/** Every refusal names its field and says what to do next. */
const explained = (missing: FieldError[]) => missing.length > 0 && missing.every((error) => Boolean(error.message && error.next_step));

const passedCheck = (subject: CardSeed, extra: Record<string, unknown> = {}) => ev(subject, 'verification', { result: 'passed', verificationKind: 'automated', ...extra });

describe('evidence template lanes', () => {
  it('seeds the six fixed lanes, intake first, participants writing only in Open and To test', () => {
    const lanes = evidenceTemplate.seedColumns(null);
    expect(lanes.map((lane) => lane.key)).toEqual([...EVIDENCE_LANES]);
    expect(lanes.map((lane) => lane.key)).toEqual(['open', 'in_progress', 'done', 'to_test', 'accepted', 'qa']);
    expect(lanes.filter((lane) => lane.userWritable).map((lane) => lane.key)).toEqual(['open', 'to_test']);
    expect(lanes.find((lane) => lane.kind === 'intake')?.key).toBe('open');
    expect(lanes.every((lane) => lane.templateLocked)).toBe(true);
    expect(evidenceTemplate.lanesEditable).toBe(false);
    expect(boardTemplate('evidence')).toBe(evidenceTemplate);
  });

  it('keeps every rule in English with a description, and the correction rule apart', () => {
    expect(TRANSITIONS.map((rule) => rule.id)).toEqual(['start', 'done', 'release', 'accept', 'test_failed', 'start_qa', 'qa_passed', 'qa_failed', 'abort', 'discard', 'restore']);
    for (const rule of [...TRANSITIONS, CORRECTION_RULE]) {
      expect(rule.description, rule.id).toMatch(/^[\x20-\x7e→–"]+$/);
      for (const param of rule.params) expect(param.description, `${rule.id}.${param.key}`).toMatch(/^[\x20-\x7e→–"]+$/);
    }
  });
});

describe('every rule with each missing requirement', () => {
  it('start needs the type, the problem and the goal, each named with its next step', () => {
    const seed = evidenceBoard();
    const complete = ready(seed, 'open');
    expect(judge(seed, complete, [], 'in_progress')).toMatchObject({ allowed: true, rule: 'start', target: { kind: 'column', columnId: seed.lane('in_progress').id } });
    for (const [field, blank] of [['card_type', { cardType: null }], ['problem', { problem: '  ' }], ['goal', { goal: null }]] as const) {
      const result = judge(seed, { ...complete, ...blank }, [], 'in_progress');
      expect([result.allowed, fields(result.missing)], field).toEqual([false, [field]]);
      expect(explained(result.missing), field).toBe(true);
    }
    const bare = judge(seed, card(seed.board.id, seed.lane('open').id, 1), [], 'in_progress');
    expect(fields(bare.missing)).toEqual(['card_type', 'problem', 'goal']);
    expect(explained(bare.missing)).toBe(true);
  });

  it('done needs a solution of the current version and a verification', () => {
    const seed = evidenceBoard();
    const subject = ready(seed, 'in_progress');
    expect(judge(seed, subject, [passedCheck(subject)], 'done')).toMatchObject({ allowed: true, rule: 'done' });
    const noCheck = judge(seed, subject, [], 'done');
    expect([fields(noCheck.missing), noCheck.missing[0]?.reason]).toEqual([['verification'], 'missing_evidence']);
    const noSolution = judge(seed, { ...subject, solution: null }, [passedCheck(subject)], 'done');
    expect(fields(noSolution.missing)).toEqual(['solution']);
    // A solution written for version 1 does not confirm version 2.
    const reopened = { ...subject, cycle: 2 };
    const stale = judge(seed, reopened, [passedCheck(reopened)], 'done');
    expect(fields(stale.missing)).toEqual(['solution']);
    expect(stale.missing[0]?.message).toContain('earlier version');
    expect(explained(stale.missing)).toBe(true);
  });

  it('verification: the newest check per kind decides, failed blocks, not_applicable needs a reason', () => {
    const seed = evidenceBoard();
    const subject = ready(seed, 'in_progress');
    const state = (rows: unknown[]) => verificationState(snapshot({ boardEvidence: rows }), version(subject));
    const failed = passedCheck(subject, { result: 'failed' });
    expect(state([failed])).toMatchObject({ ok: false, problem: expect.stringContaining('automated') });
    expect(state([failed, passedCheck(subject)]).ok).toBe(true);
    // Order is by time, not by position in the list.
    expect(state([passedCheck(subject), failed]).ok).toBe(true);
    const earlier = passedCheck(subject);
    expect(state([passedCheck(subject, { result: 'failed' }), earlier]).ok).toBe(false);
    expect(state([passedCheck(subject), passedCheck(subject, { verificationKind: 'manual', result: 'failed' })]).ok).toBe(false);
    expect(state([passedCheck(subject, { result: 'not_applicable', body: 'No code path is touched' })]).ok).toBe(true);
    expect(state([passedCheck(subject, { result: 'not_applicable', body: '   ' })]).ok).toBe(false);
    expect(state([passedCheck(subject, { result: 'not_checked' })]).ok).toBe(false);
    expect(state([passedCheck(subject, { cycle: 0 })]).ok).toBe(false);
  });

  it('release needs an explicit production confirmation and the live version, never a commit', () => {
    const seed = evidenceBoard();
    const subject = ready(seed, 'done');
    const checks = [passedCheck(subject)];
    const ok = judge(seed, subject, checks, 'to_test', { params: { production_confirmed: true, release_version: '2.4.1' } });
    expect(ok).toMatchObject({ allowed: true, rule: 'release' });
    for (const params of [{}, { production_confirmed: true }, { release_version: '2.4.1' }, { production_confirmed: false, release_version: '2.4.1' }, { production_confirmed: 'true', release_version: '2.4.1' }, { production_confirmed: true, release_version: '  ' }]) {
      const result = judge(seed, subject, checks, 'to_test', { params });
      expect(result.allowed, JSON.stringify(params)).toBe(false);
      expect(explained(result.missing)).toBe(true);
    }
    expect(fields(judge(seed, subject, checks, 'to_test', { params: { release_version: '2.4.1', note: 'merged as abc123' } }).missing)).toEqual(['params.production_confirmed']);
    expect(judge(seed, subject, checks, 'to_test', { params: { production_confirmed: true, release_version: 'v'.repeat(101) } }).missing).toEqual([
      expect.objectContaining({ field: 'params.release_version', reason: 'max' }),
    ]);
    // The state requirements of done apply again.
    expect(fields(judge(seed, subject, [], 'to_test', { params: { production_confirmed: true, release_version: '2.4.1' } }).missing)).toEqual(['verification']);
  });

  it('accept needs the current release; console users accept for themselves, an agent must quote the actual feedback (N6)', () => {
    const seed = evidenceBoard();
    const subject = ready(seed, 'to_test');
    const release = ev(subject, 'release', { basis: 'confirmed', version: '2.4.1' });
    const noRelease = judge(seed, subject, [], 'accepted', { actor: actors.participant });
    expect([noRelease.allowed, fields(noRelease.missing)]).toEqual([false, ['production_confirmation']]);
    // Any console user allowed to accept does so for themselves, without a note: owner or admin (manage) and participants alike, also through Chatty.
    const chatty: BoardActor = { ...actors.manager, channel: 'chatty' };
    for (const actor of [actors.participant, actors.manager, chatty]) {
      const own = judge(seed, subject, [release], 'accepted', { actor });
      expect(own, `${actor.role}/${actor.channel}`).toMatchObject({ allowed: true, rule: 'accept', missing: [] });
      expect(own.params, `${actor.role}/${actor.channel}`).toEqual([expect.objectContaining({ key: 'note', required: false })]);
    }
    // An agent, or any actor that is not a console user, only records what the customer said.
    const system: BoardActor = { principalId: 'system', kind: 'system', role: 'manage', channel: 'system', display: 'System' };
    for (const actor of [actors.agent, system]) {
      const silent = judge(seed, subject, [release], 'accepted', { actor });
      expect([silent.allowed, fields(silent.missing)], actor.kind).toEqual([false, ['params.note']]);
      expect(silent.missing[0]?.next_step).toMatch(/real feedback/);
      expect(silent.params).toEqual([expect.objectContaining({ key: 'note', required: true })]);
      expect(judge(seed, subject, [release], 'accepted', { actor, params: { note: 'Customer mail of 14 Dec: "works for us"' } }).allowed).toBe(true);
    }
  });

  it('test_failed needs the feedback and starts a new version', () => {
    const seed = evidenceBoard();
    const subject = ready(seed, 'to_test');
    const silent = judge(seed, subject, [], 'open', { actor: actors.participant });
    expect([silent.allowed, fields(silent.missing)]).toEqual([false, ['params.feedback']]);
    expect(explained(silent.missing)).toBe(true);
    const result = judge(seed, subject, [], 'open', { actor: actors.participant, params: { feedback: 'Saving still fails' } });
    expect(result).toMatchObject({ allowed: true, rule: 'test_failed', reopens: true });
  });

  it('start_qa needs an acceptance of the current release', () => {
    const seed = evidenceBoard();
    const subject = ready(seed, 'accepted');
    const first = ev(subject, 'release', { basis: 'confirmed', version: '1' });
    const second = ev(subject, 'release', { basis: 'confirmed', version: '2' });
    const acceptedFirst = ev(subject, 'acceptance', { basis: 'customer', releaseId: first.id });
    expect(judge(seed, subject, [first, acceptedFirst], 'qa')).toMatchObject({ allowed: true, rule: 'start_qa' });
    // A newer release needs its own acceptance.
    const stale = judge(seed, subject, [first, acceptedFirst, second], 'qa');
    expect([stale.allowed, fields(stale.missing)]).toEqual([false, ['acceptance']]);
    expect(explained(stale.missing)).toBe(true);
    expect(fields(judge(seed, subject, [], 'qa').missing)).toEqual(['acceptance']);
  });

  it('qa_passed needs a current passed QA result and archives as completed', () => {
    const seed = evidenceBoard();
    const subject = ready(seed, 'qa');
    const none = judge(seed, subject, [], 'archive');
    expect([none.allowed, fields(none.missing), none.missing[0]?.message]).toEqual([false, ['qa'], expect.stringContaining('no QA result')]);
    const passed = ev(subject, 'qa', { result: 'passed' });
    const failed = ev(subject, 'qa', { result: 'failed' });
    const failedLast = judge(seed, subject, [passed, failed], 'archive');
    expect([failedLast.allowed, failedLast.missing[0]?.message]).toEqual([false, expect.stringContaining('"failed"')]);
    expect(explained(failedLast.missing)).toBe(true);
    const passedLast = judge(seed, subject, [failed, ev(subject, 'qa', { result: 'passed' })], 'archive');
    expect(passedLast).toMatchObject({ allowed: true, rule: 'qa_passed', target: { kind: 'archive', archiveKind: 'qa_passed' }, reopens: false });
    // QA of an earlier version does not count.
    expect(judge(seed, { ...subject, cycle: 2 }, [passed], 'archive').allowed).toBe(false);
  });

  it('qa_failed needs the finding and starts a new version', () => {
    const seed = evidenceBoard();
    const subject = ready(seed, 'qa');
    expect(fields(judge(seed, subject, [], 'open').missing)).toEqual(['params.finding']);
    expect(judge(seed, subject, [], 'open', { params: { finding: 'Umlauts break the export' } })).toMatchObject({ allowed: true, rule: 'qa_failed', reopens: true });
  });

  it('abort needs a reason from In progress and Done, and starts a new version', () => {
    const seed = evidenceBoard();
    for (const lane of ['in_progress', 'done']) {
      const subject = ready(seed, lane);
      expect(fields(judge(seed, subject, [], 'open').missing), lane).toEqual(['params.reason']);
      expect(judge(seed, subject, [], 'open', { params: { reason: 'Superseded' } }), lane).toMatchObject({ allowed: true, rule: 'abort', reopens: true });
    }
  });

  it('discard needs a reason and archives as discarded; restore reopens into Open', () => {
    const seed = evidenceBoard();
    const subject = card(seed.board.id, seed.lane('open').id, 1);
    expect(fields(judge(seed, subject, [], 'archive').missing)).toEqual(['params.reason']);
    expect(judge(seed, subject, [], 'archive', { params: { reason: 'Duplicate of #3' } })).toMatchObject({ allowed: true, rule: 'discard', target: { kind: 'archive', archiveKind: 'discarded' } });
    const archived = { ...subject, archivedAt: now, archiveKind: 'qa_passed', columnId: seed.lane('qa').id };
    for (const to of ['restore', 'open'])
      expect(judge(seed, archived, [], to), to).toMatchObject({ allowed: true, rule: 'restore', reopens: true, target: { kind: 'restore', columnId: seed.lane('open').id } });
    expect(judge(seed, archived, [], 'in_progress').allowed).toBe(false);
    expect(judge(seed, subject, [], 'restore').allowed).toBe(false);
  });
});

describe('roles', () => {
  it('lets a participant only accept or return work in To test', () => {
    const seed = evidenceBoard();
    const refusedFor = (lane: string, to: string, actor: BoardActor, params: Record<string, unknown> = {}) => {
      const result = judge(seed, ready(seed, lane), [], to, { actor, params });
      return result.allowed ? null : result.missing[0];
    };
    expect(refusedFor('open', 'in_progress', actors.participant)).toMatchObject({ field: 'to', reason: 'locked', message: expect.stringContaining('managers and agents') });
    expect(refusedFor('qa', 'open', actors.participant, { finding: 'x' })).toMatchObject({ reason: 'locked' });
    expect(refusedFor('open', 'archive', actors.participant, { reason: 'x' })).toMatchObject({ reason: 'locked' });
    expect(refusedFor('to_test', 'open', actors.participant, { feedback: 'x' })).toBeNull();
    for (const to of ['open', 'in_progress', 'accepted']) expect(refusedFor('to_test', to, actors.reader, { feedback: 'x' }), to).toMatchObject({ reason: 'locked' });
  });

  it('offers a participant only the rules their role may take, and no corrections', () => {
    const seed = evidenceBoard();
    expect(offered(seed, ready(seed, 'open'), [], actors.participant)).toEqual([]);
    const inTest = offered(seed, ready(seed, 'to_test'), [], actors.participant);
    expect(inTest.map((entry) => [entry.to, entry.rule])).toEqual([['accepted', 'accept'], ['open', 'test_failed']]);
    expect(offered(seed, ready(seed, 'to_test'), [], actors.reader)).toEqual([]);
  });
});

describe('allowed actions for managers and agents', () => {
  it('lists the regular rules first, then one correction per other active lane, each target once', () => {
    const seed = evidenceBoard();
    const subject = card(seed.board.id, seed.lane('open').id, 1);
    const actions = offered(seed, subject, [], actors.agent);
    expect(actions.map((entry) => [entry.to, entry.rule])).toEqual([
      ['in_progress', 'start'],
      ['archive', 'discard'],
      ['done', 'correction'],
      ['to_test', 'correction'],
      ['accepted', 'correction'],
      ['qa', 'correction'],
    ]);
    // Judged on the card's state, parameters listed but not checked.
    expect(actions[0]).toMatchObject({ allowed: false, missing: [expect.objectContaining({ field: 'card_type' }), expect.anything(), expect.anything()] });
    expect(actions[1]).toMatchObject({ allowed: true, params: [expect.objectContaining({ key: 'reason', required: true })] });
    expect(actions.find((entry) => entry.to === 'to_test')?.params.map((param) => [param.key, param.required])).toEqual([
      ['reason', true],
      ['production_confirmed', true],
      ['release_version', true],
    ]);
    expect(actions.find((entry) => entry.to === 'qa')?.params.map((param) => param.key)).toEqual(['reason', 'note']);
    expect(actions.find((entry) => entry.to === 'done')?.params.map((param) => param.key)).toEqual(['reason']);
  });

  it('marks corrections back to Open as reopens and offers only restore from the archive', () => {
    const seed = evidenceBoard();
    const inQa = ready(seed, 'qa');
    const fromQa = offered(seed, inQa, [], actors.manager);
    expect(fromQa.find((entry) => entry.to === 'open')).toMatchObject({ rule: 'qa_failed', reopens: true });
    expect(fromQa.find((entry) => entry.to === 'in_progress')).toMatchObject({ rule: 'correction', reopens: false });
    const archived = offered(seed, { ...inQa, archivedAt: now }, [], actors.manager);
    expect(archived.map((entry) => [entry.to, entry.rule])).toEqual([['restore', 'restore']]);
  });
});

describe('corrections', () => {
  it('lets a regular rule win over correction: true', () => {
    const seed = evidenceBoard();
    const result = judge(seed, card(seed.board.id, seed.lane('open').id, 1), [], 'in_progress', { correction: true, params: { reason: 'Skip' } });
    expect([result.rule, fields(result.missing)]).toEqual(['start', ['card_type', 'problem', 'goal']]);
  });

  it('asks for the parameters each target needs', () => {
    const seed = evidenceBoard();
    const subject = card(seed.board.id, seed.lane('open').id, 1);
    const correct = (to: string, params: Record<string, unknown>, evidence: unknown[] = []) =>
      judge(seed, subject, evidence, to, { correction: true, params: { reason: 'Misfiled', ...params } });
    expect(correct('done', {})).toMatchObject({ allowed: true, rule: 'correction', reopens: false });
    expect(fields(correct('to_test', {}).missing)).toEqual(['params.production_confirmed', 'params.release_version']);
    expect(correct('to_test', { production_confirmed: true, release_version: '3.0' }).allowed).toBe(true);
    // A current release already confirms production.
    expect(correct('to_test', {}, [ev(subject, 'release', { basis: 'confirmed', version: '3.0' })]).allowed).toBe(true);
    for (const to of ['accepted', 'qa']) {
      expect(fields(correct(to, {}).missing), to).toEqual(['params.note']);
      expect(explained(correct(to, {}).missing)).toBe(true);
      expect(correct(to, { note: 'Customer phoned on 12 Dec and accepted' }).allowed, to).toBe(true);
      expect(correct(to, {}, [ev(subject, 'acceptance', { basis: 'customer' })]).allowed, to).toBe(true);
    }
  });

  it('never archives or restores by correction, and reopens when returning to Open', () => {
    const seed = evidenceBoard();
    const inDone = ready(seed, 'done');
    expect(judge(seed, ready(seed, 'accepted'), [], 'archive', { correction: true, params: { reason: 'x' } }).missing[0]).toMatchObject({ field: 'to', reason: 'locked' });
    expect(judge(seed, { ...inDone, archivedAt: now }, [], 'qa', { correction: true, params: { reason: 'x' } }).allowed).toBe(false);
    expect(judge(seed, ready(seed, 'accepted'), [], 'open', { correction: true, params: { reason: 'Wrong card' } })).toMatchObject({ allowed: true, rule: 'correction', reopens: true });
    expect(judge(seed, ready(seed, 'qa'), [], 'in_progress', { correction: true, params: { reason: 'x' } }).reopens).toBe(false);
  });

  it('refuses an irregular move without correction and says how to correct it', () => {
    const seed = evidenceBoard();
    const result = judge(seed, card(seed.board.id, seed.lane('open').id, 1), [], 'qa');
    expect([result.allowed, result.missing[0]?.reason, result.missing[0]?.next_step]).toEqual([false, 'locked', expect.stringContaining('correction: true')]);
    expect(judge(seed, card(seed.board.id, seed.lane('open').id, 1), [], 'qa', { actor: actors.participant }).missing[0]?.next_step).not.toContain('correction');
  });
});

describe('targets', () => {
  it('follows next under the regular rule and refuses it at the end', () => {
    const seed = evidenceBoard();
    expect(judge(seed, ready(seed, 'open'), [], 'next')).toMatchObject({ allowed: true, rule: 'start', target: { kind: 'column', columnId: seed.lane('in_progress').id } });
    const fromTest = judge(seed, ready(seed, 'to_test'), [ev(ready(seed, 'to_test'), 'release', { basis: 'confirmed', version: '1' })], 'next', { actor: actors.participant });
    expect(fromTest).toMatchObject({ rule: 'accept' });
    const end = judge(seed, ready(seed, 'qa'), [], 'next');
    expect([end.allowed, end.missing[0]?.next_step]).toEqual([false, expect.stringContaining('allowed_actions')]);
  });

  it('refuses Questions as a lane and points to question_ask, and unknown lanes as input errors', () => {
    const seed = evidenceBoard();
    const subject = ready(seed, 'open');
    expect(judge(seed, subject, [], 'questions').missing).toEqual([expect.objectContaining({ field: 'to', reason: 'format', next_step: expect.stringContaining('question_ask') })]);
    expect(judge(seed, subject, [], 'backlog').missing).toEqual([expect.objectContaining({ field: 'to', reason: 'format' })]);
    expect(judge(seed, subject, [], 'open').missing).toEqual([expect.objectContaining({ field: 'to', reason: 'locked' })]);
  });
});

describe('evidence of the current version', () => {
  it('stops counting older releases, acceptances and QA once the cycle rises', () => {
    const seed = evidenceBoard();
    const first = ready(seed, 'open');
    const release = ev(first, 'release', { basis: 'confirmed', version: '1' });
    const rows = [release, ev(first, 'acceptance', { basis: 'customer', releaseId: release.id }), ev(first, 'qa', { result: 'passed' })];
    const view = snapshot({ boardEvidence: rows });
    expect([currentRelease(view, version(first))?.id, currentAcceptance(view, version(first))?.releaseId, currentQa(view, version(first))?.result]).toEqual([
      release.id,
      release.id,
      'passed',
    ]);
    const second = { id: first.id, cycle: 2 };
    expect([currentRelease(view, second), currentAcceptance(view, second), currentQa(view, second)]).toEqual([null, null, null]);
  });

  it('exposes the rules as data: lanes, transitions with roles and requirements, the correction and the notes', () => {
    const seed = evidenceBoard();
    type Listed = { key: string; rule: string; from: string[]; to: string; roles: string[]; requires: string[] };
    const rules = evidenceTemplate.rules(seed.columns as never) as { lanes: Listed[]; transitions: Listed[]; requirements: Record<string, string>; notes: string[] };
    expect(rules).toMatchObject({ template: 'evidence', enforce_rules: true });
    expect(rules.lanes.map((lane) => lane.key)).toEqual([...EVIDENCE_LANES]);
    expect(rules.transitions.find((rule) => rule.rule === 'accept')).toMatchObject({ roles: ['manage', 'agent', 'participate'], requires: ['current_release'] });
    expect(rules.transitions.find((rule) => rule.rule === 'restore')).toMatchObject({ from: ['archive'], to: 'restore' });
    expect(Object.keys(rules.requirements).sort()).toEqual(['current_acceptance', 'current_release', 'goal', 'problem', 'qa_passed', 'solution', 'type', 'verification']);
    expect(rules.notes.join(' ')).toMatch(/commit or a merge is no proof of production/);
    expect(rules.notes.join(' ')).toMatch(/never moves a card/);
  });
});
