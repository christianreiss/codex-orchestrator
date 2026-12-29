import { describe, it, expect } from 'vitest';
import {
  acceptActivity,
  activityView,
  displayActivityView,
  QUIET_TURN_MS,
  attentionApplies,
  APPROVAL_ATTENTION_MAX_MS,
  approvalWaitEnded,
  activityInputSchema,
  appliedObservations,
  observationApplied,
  withAppliedObservation,
  WATCHDOG_OBSERVATION_MAX,
  type ActivityInput,
} from '../../../src/services/agent-activity.js';
const now = Date.parse('2026-10-11T12:00:00Z');
const input: ActivityInput = {
  generation: '11111111-1111-4111-8111-111111111111',
  binding_generation: 3,
  native_session_id: 'native',
  sequence: 1,
  state: 'working',
  wait_reason: null,
  source: 'codex-thread',
  evidence_age_ms: 0,
};
const session = {
  engine: 'codex',
  upstreamSessionId: 'native',
  bindingGeneration: 3,
  endedAt: null,
  receiver: {
    generation: input.generation,
    native_session_id: 'native',
    protocol: 'codex-queue-v1',
    heartbeat_at: new Date(now).toISOString(),
    failure: null,
    probes: { portal: {} },
  },
};
describe('native activity observation', () => {
  it('keeps a native alert actionable only during its own wait', () => {
    const claude = { ...session, engine: 'claude' };
    const approvalId = '22222222-2222-4222-8222-222222222222';
    const payload = { approval_id: approvalId, wait_reason: 'approval' };
    const waiting = acceptActivity(claude, { ...input, state: 'waiting', wait_reason: 'approval', source: 'claude-hooks', approval_id: approvalId }, now);
    const view = activityView({ ...claude, activity: waiting }, now);
    expect(attentionApplies(payload, waiting, view)).toBe(true);
    const resumed = { ...claude, receiver: { ...claude.receiver, generation: '33333333-3333-4333-8333-333333333333' }, activity: waiting };
    const reported = acceptActivity(resumed, { ...input, state: 'waiting', wait_reason: 'approval', source: 'claude-hooks', approval_id: approvalId, generation: resumed.receiver.generation }, now + 100);
    expect(attentionApplies(payload, reported, activityView({ ...resumed, activity: reported }, now + 100))).toBe(true);
    expect(attentionApplies({ ...payload, approval_id: input.generation }, waiting, view)).toBe(false);
    expect(attentionApplies(payload, waiting, { ...view, state: 'unknown', wait_reason: null })).toBe(false);
    const since = new Date(now).toISOString();
    expect(attentionApplies(payload, waiting, view, since, now + APPROVAL_ATTENTION_MAX_MS - 1)).toBe(true);
    expect(attentionApplies(payload, waiting, view, since, now + APPROVAL_ATTENTION_MAX_MS)).toBe(false);
    expect(attentionApplies({}, null, view, since, now + APPROVAL_ATTENTION_MAX_MS)).toBe(true);
    expect(attentionApplies({}, null, view)).toBe(true);
  });
  it('expires evidence independently of wrapper contact and turn age', () => {
    const activity = acceptActivity(session, input, now);
    expect(activityView({ ...session, activity }, now + 44_999).state).toBe('working');
    expect(activityView({ ...session, activity }, now + 45_000).state).toBe('unknown');
  });
  it('keeps a receiver-bound observation while its receiver is fresh', () => {
    const activity = acceptActivity(session, { ...input, receiver_bound: true }, now);
    expect(activityView({ ...session, activity }, now + 44_999).state).toBe('working');
    const later = now + 600_000;
    const beating = { ...session, receiver: { ...session.receiver, heartbeat_at: new Date(later - 1000).toISOString() } };
    const view = activityView({ ...beating, activity }, later);
    expect(view.state).toBe('working');
    expect(view.expires_at).toBe(new Date(later - 1000 + 45_000).toISOString());
    // A silent receiver still ends it.
    expect(activityView({ ...session, activity }, later).state).toBe('unknown');
  });
  describe('a turn that went silent', () => {
    const claude = { ...session, engine: 'claude' };
    const report = (activity: unknown, patch: Partial<ActivityInput>, at: number) =>
      acceptActivity({ ...claude, activity }, { ...input, source: 'claude-hooks', receiver_bound: true, ...patch }, at, true);
    const quiet = { state: 'unknown', evidence_age_ms: 46_000, sequence: 2 } as const;
    const at = now + 46_000;
    const shown = (activity: unknown, when = at, question = false, connected = true) =>
      displayActivityView({ ...claude, activity }, when, question, connected).state;
    it('stays working for people and unknown for supervision, for a bounded time', () => {
      const working = report(null, {}, now);
      const activity = report(working, quiet, at);
      expect(activity?.state).toBe('unknown');
      expect(activityView({ ...claude, activity }, at, false, true).state).toBe('unknown');
      expect(displayActivityView({ ...claude, activity }, at, false, true)).toMatchObject({
        state: 'working', reason: null, changed_at: working!.changed_at, expires_at: new Date(now + QUIET_TURN_MS).toISOString(),
      });
      // Another report of the same silence neither ends nor extends it.
      const again = report(activity, { ...quiet, sequence: 3, evidence_age_ms: 60_000 }, now + 60_000);
      expect(shown(again, now + QUIET_TURN_MS - 1)).toBe('working');
      expect(shown(again, now + QUIET_TURN_MS)).toBe('unknown');
    });
    it('ends with a later idle, a lost connection or an open question', () => {
      const activity = report(report(null, {}, now), quiet, at);
      expect(shown(report(activity, { state: 'idle', sequence: 3 }, at + 1), at + 1)).toBe('idle');
      expect(shown(activity, at, false, false)).toBe('unknown');
      expect(shown(activity, at, true)).toBe('waiting');
    });
    it('needs working evidence that merely grew old', () => {
      const working = report(null, {}, now);
      expect(shown(report(report(null, { state: 'idle' }, now), quiet, at))).toBe('unknown');
      expect(shown(report(report(null, { state: 'waiting', wait_reason: 'input' }, now), quiet, at))).toBe('unknown');
      expect(shown(report(working, { ...quiet, evidence_age_ms: 0 }, at))).toBe('unknown');
      expect(shown(report(null, quiet, at))).toBe('unknown');
      expect(shown(report({ ...working, generation: '22222222-2222-4222-8222-222222222222' }, quiet, at))).toBe('unknown');
    });
  });
  it('uses explicit connection authority without renewing the legacy heartbeat', () => {
    const later = now + 600_000;
    const activity = acceptActivity(session, { ...input, receiver_bound: true }, later, true);
    expect(activityView({ ...session, activity }, later + 600_000, false, true)).toMatchObject({
      state: 'working', expires_at: null,
    });
    expect(activityView({ ...session, activity }, later, false, false).state).toBe('unknown');
    expect(() => acceptActivity(session, input, now, false)).toThrow(/no longer owns/);
    // Legacy observations still expire independently of an attached transport.
    const oldEvidence = acceptActivity(session, input, later, true);
    expect(activityView({ ...session, activity: oldEvidence }, later + 45_000, false, true).state).toBe('unknown');
  });
  it.each([
    { binding_generation: 2 }, { native_session_id: 'other' },
    { generation: '22222222-2222-4222-8222-222222222222' }, { source: 'grok-session' },
  ])('connection presence never bypasses the exact observer identity %j', (patch) => {
    expect(() => acceptActivity(session, { ...input, ...patch } as ActivityInput, now, true)).toThrow(/no longer owns/);
  });
  it('does not refresh hook evidence or duplicate receipts', () => {
    const activity = acceptActivity(session, { ...input, evidence_age_ms: 40_000 }, now)!;
    expect(activity.expires_at).toBe(new Date(now + 5000).toISOString());
    expect(acceptActivity({ ...session, activity }, { ...input, evidence_age_ms: 0 }, now + 1000)).toBeNull();
    expect(
      acceptActivity({ ...session, activity }, { ...input, sequence: 2, evidence_age_ms: 41_000 }, now + 1000)
        ?.expires_at,
    ).toBe(activity.expires_at);
  });
  it.each([
    { binding_generation: 2 },
    { native_session_id: 'other' },
    { generation: '22222222-2222-4222-8222-222222222222' },
    { source: 'grok-session' },
  ])('rejects stale or cross-engine ownership %j', (patch) => {
    expect(() => acceptActivity(session, { ...input, ...patch } as ActivityInput, now)).toThrow(
      /no longer owns/,
    );
  });
  it('invalidates observations on reconnect, disconnect and finish', () => {
    const activity = acceptActivity(session, input, now);
    for (const patch of [
      { bindingGeneration: 4 },
      { upstreamSessionId: 'other' },
      { endedAt: new Date(now).toISOString() },
      { receiver: { ...session.receiver, failure: 'disconnected' } },
    ]) {
      expect(activityView({ ...session, activity, ...patch }, now).state).toBe('unknown');
    }
  });
  it('keeps work ahead of portal questions and offers an explicit input wait otherwise', () => {
    expect(activityView({ ...session, activity: acceptActivity(session, input, now) }, now, true).state).toBe(
      'working',
    );
    expect(activityView(session, now, true)).toMatchObject({
      state: 'waiting',
      source: 'portal-question',
      wait_reason: 'input',
    });
  });
  it('keeps applied watchdog observations across activity reports, bounded by count and age', () => {
    const id = (n: number) => n.toString(16).padStart(32, '0');
    let activity: unknown = withAppliedObservation(null, id(1), now);
    expect(observationApplied(activity, id(1), now)).toBe(true);
    // A new activity report carries them forward.
    activity = acceptActivity({ ...session, activity }, input, now);
    expect(observationApplied(activity, id(1), now)).toBe(true);
    expect(activityView({ ...session, activity }, now).state).toBe('working');
    for (let n = 2; n <= WATCHDOG_OBSERVATION_MAX + 5; n += 1) activity = withAppliedObservation(activity, id(n), now);
    expect(appliedObservations(activity, now)).toHaveLength(WATCHDOG_OBSERVATION_MAX);
    expect(observationApplied(activity, id(1), now)).toBe(false);
    // A day later nothing is remembered (the broker keeps its spool as long).
    expect(observationApplied(activity, id(WATCHDOG_OBSERVATION_MAX + 5), now + 24 * 3_600_000)).toBe(false);
  });
  it('validates wire state and bounded ages', () => {
    expect(activityInputSchema.safeParse(input).success).toBe(true);
    for (const patch of [
      { state: 'busy' },
      { state: 'waiting' },
      { evidence_age_ms: -1 },
      { sequence: 0 },
      { wait_reason: 'approval' },
    ]) {
      expect(activityInputSchema.safeParse({ ...input, ...patch }).success).toBe(false);
    }
  });
});

describe('approvalWaitEnded', () => {
  const id = '11111111-1111-4111-8111-111111111111', other = '22222222-2222-4222-8222-222222222222';
  it('counts only positive evidence that the named wait is over', () => {
    expect(approvalWaitEnded({ state: 'working', wait_reason: null }, id)).toBe(true);
    expect(approvalWaitEnded({ state: 'idle', wait_reason: null }, id)).toBe(true);
    expect(approvalWaitEnded({ state: 'waiting', wait_reason: 'input' }, id)).toBe(true);
    expect(approvalWaitEnded({ state: 'waiting', wait_reason: 'approval', approval_id: other }, id)).toBe(true);
    expect(approvalWaitEnded({ state: 'waiting', wait_reason: 'approval', approval_id: id }, id)).toBe(false);
    // An approval wait without an ID (Codex, Kimi, older cxx) and unknown prove nothing.
    expect(approvalWaitEnded({ state: 'waiting', wait_reason: 'approval' }, id)).toBe(false);
    expect(approvalWaitEnded({ state: 'unknown', wait_reason: null }, id)).toBe(false);
    expect(approvalWaitEnded({ state: 'waiting', wait_reason: 'approval', approval_id: id }, null)).toBe(true);
  });
});
