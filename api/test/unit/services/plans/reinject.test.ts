/**
 * Card #2 P3: the server side of plan brief re-injection (§5.2). L1 appends the
 * target's current brief to server-built continuations at staging time (D10);
 * L2 hands a cxx that announced `plan_notice_version >= 1` the brief and its
 * digest. Both disappear while `plans_enabled` is off (D13).
 */
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import type { StateSeed } from '../../../../src/control-plane/state/catalog.js';
import { mutateOwnerState } from '../../../../src/control-plane/state/runtime.js';
import { stageUpdate } from '../../../../src/control-plane/state/rows.js';
import { withNativePrincipal } from '../../../../src/control-plane/state/native-principal.js';
import { PlansService } from '../../../../src/services/plans.js';
import { PLANS_ENABLED_FLAG } from '../../../../src/services/plans/contract.js';
import {
  addressBrief,
  bodiesWithPlanBrief,
  briefDigest,
  planApprovalNote,
  planReinjection,
  sessionBriefFields,
  withPlanBrief,
} from '../../../../src/services/plans/reinject.js';
import { noticeStepMoved, planNoticeId, type PlanNotifier } from '../../../../src/services/plans/notices.js';
import { tickOwnedSchedules } from '../../../../src/services/schedules/owner.js';
import { agentSchedules } from '../../../../src/db/schema.js';
import { WatchdogsService } from '../../../../src/services/watchdogs.js';
import { decrypt, encrypt } from '../../../../src/security/secret-box.js';
import { supervisorFixture } from '../../../helpers/supervisor.js';

const closers: Array<() => void> = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
});
const MINUTE = 60_000;
const at = (ms: number) => new Date(Date.now() + ms).toISOString();
const rid = () => `req-${randomUUID()}`;

function fixture(plansOn = true) {
  const now = new Date().toISOString();
  const f = supervisorFixture('claude', {
    versions: [
      ...['agent_messaging_enabled', 'agent_supervisor_enabled'].map((name) => ({ name, version: '1', updatedAt: now })),
      { name: PLANS_ENABLED_FLAG, version: '1', updatedAt: now },
    ],
  } as unknown as StateSeed);
  closers.push(f.close);
  const plans = new PlansService({ db: f.db, keyring: f.keyring, publicBaseUrl: 'https://plans.test' });
  /** Run a plan write as the native principal of agent `index`. */
  const as = <T>(index: number, run: (service: PlansService, context: ReturnType<PlansService['context']>) => Promise<T>) =>
    withNativePrincipal({ sessionId: f.agents[index]!.id, bridgeToken: f.token }, () => run(plans, plans.context({ id: 94251 })));
  const setPlans = (on: boolean) =>
    mutateOwnerState(f.owner, {
      kind: 'test.plans',
      payload: { on },
      prepare: (ctx) => {
        stageUpdate(ctx, 'versions', PLANS_ENABLED_FLAG, { version: on ? '1' : '0' });
        return null;
      },
    });
  const capability = (index: number, version: number | null) =>
    mutateOwnerState(f.owner, {
      kind: 'test.caps',
      payload: { index },
      prepare: (ctx) => {
        const id = f.agents[index]!.id;
        const caps = { ...(ctx.draft.get('agentSessions', id)!.adapterCapabilities as Record<string, unknown>) };
        if (version === null) delete caps.plan_notice_version;
        else caps.plan_notice_version = version;
        stageUpdate(ctx, 'agentSessions', id, { adapterCapabilities: caps });
        return null;
      },
    });
  return { f, plans, as, setPlans, capability, plansOn };
}

async function createPlan(fx: ReturnType<typeof fixture>, slug = `p3-${randomUUID().slice(0, 8)}`) {
  const created = await fx.as(0, (service, context) =>
    service.create(
      {
        request_id: rid(),
        title: 'Re-injection',
        slug,
        requester: { kind: 'admin', id: '1', display: 'Operator' },
        order: 'Ship P3.',
        rules: { push: 'never', deploy: 'never' },
        start_state: { sha: 'b929aaf7a' },
        target: { statement: 'Every context loss delivers the brief.' },
        steps: [
          { key: 'S1', title: 'Server', goal: 'Append the brief' },
          { key: 'S2', title: 'Wrapper', goal: 'Deliver the notice', depends_on: ['S1'] },
        ],
      },
      context,
    ),
  );
  return created as unknown as { slug: string; coordinator_token: string; plan_id: string };
}

describe('brief digest', () => {
  const brief = [
    'PLAN/1 p rev 2 · active · you: coordinator (gen 1)',
    'Goal: g',
    'Now: S1 "Server" pending.',
    'Last: 10:00 "one"',
    'Rules: push never · deploy never · questions ask.',
  ].join('\n');
  it('ignores the journal tail, so progress lines never re-inject the brief', () => {
    expect(briefDigest(brief)).toBe(briefDigest(brief.replace('Last: 10:00 "one"', 'Last: 10:05 "two" · 10:00 "one"')));
    expect(briefDigest(brief)).toMatch(/^[0-9a-f]{64}$/);
  });
  it('changes when the step, a decision or a rule changes', () => {
    expect(briefDigest(brief)).not.toBe(briefDigest(brief.replace('pending', 'in_progress')));
    expect(briefDigest(brief)).not.toBe(briefDigest(brief.replace('push never', 'push allowed')));
  });
});

describe('delivery class per engine', () => {
  it('derives it from the engine and the announced plan_notice_version, never from a cxx version', () => {
    const caps = { plan_notice_version: 1 };
    expect(planReinjection('claude', caps)).toEqual({ session_start: true, compaction: 'hook' });
    expect(planReinjection('kimi', caps)).toEqual({ session_start: true, compaction: 'next_turn' });
    expect(planReinjection('grok', caps)).toEqual({ session_start: true, compaction: 'none' });
    expect(planReinjection('codex', caps)).toEqual({ session_start: true, compaction: 'none' });
    for (const engine of ['claude', 'codex', 'grok', 'kimi']) expect(planReinjection(engine, { workflow_protocol_version: 2 })).toEqual({ session_start: false, compaction: 'none' });
  });
});

describe('L1 and L2 against the owner state', () => {
  it('appends the current brief only for an open plan role while the module is on', async () => {
    const fx = fixture();
    const [coordinator, other] = fx.f.agents;
    expect(withPlanBrief(fx.f.state.snapshot(), coordinator!.addressId, 'Continue.')).toBe('Continue.');
    await createPlan(fx);
    const snapshot = fx.f.state.snapshot();
    const brief = addressBrief(snapshot, coordinator!.addressId)!.brief;
    expect(brief).toMatch(/^PLAN\/1 p3-[0-9a-f]{8} rev \d+ · active · you: coordinator/);
    expect(withPlanBrief(snapshot, coordinator!.addressId, 'Continue.')).toBe(`Continue.\n\n${brief}`);
    expect(withPlanBrief(snapshot, other!.addressId, 'Continue.')).toBe('Continue.');
    await fx.setPlans(false);
    expect(withPlanBrief(fx.f.state.snapshot(), coordinator!.addressId, 'Continue.')).toBe('Continue.');
  });

  it('gives every moved address of an ACCOUNT/1 notice its own brief, and the rest the plain notice', async () => {
    const fx = fixture();
    const [coordinator, other, third] = fx.f.agents;
    await createPlan(fx);
    const content = 'ACCOUNT/1 switched: this claude session now runs on beta (#2).';
    const bodies = bodiesWithPlanBrief(fx.f.state.snapshot(), [coordinator!.addressId, other!.addressId, third!.addressId, other!.addressId], content);
    const brief = addressBrief(fx.f.state.snapshot(), coordinator!.addressId)!.brief;
    expect([...bodies.entries()]).toEqual([
      [`${content}\n\n${brief}`, [coordinator!.addressId]],
      [content, [other!.addressId, third!.addressId]],
    ]);
    await fx.setPlans(false);
    expect([...bodiesWithPlanBrief(fx.f.state.snapshot(), [coordinator!.addressId], content).keys()]).toEqual([content]);
  });

  it('sends the poll and self fields only to a session that announced plan_notice_version >= 1', async () => {
    const fx = fixture();
    const [coordinator, other] = fx.f.agents;
    await createPlan(fx);
    expect(sessionBriefFields(fx.f.state.snapshot(), coordinator!.id)).toEqual({});
    await fx.capability(0, 1);
    await fx.capability(1, 1);
    const snapshot = fx.f.state.snapshot();
    const brief = addressBrief(snapshot, coordinator!.addressId)!.brief;
    expect(sessionBriefFields(snapshot, coordinator!.id)).toEqual({ plan_brief: brief, plan_brief_digest: briefDigest(brief) });
    expect(sessionBriefFields(snapshot, coordinator!.id, { text: false })).toEqual({ plan_brief_digest: briefDigest(brief) });
    // A session without a plan role learns that there is none.
    expect(sessionBriefFields(snapshot, other!.id)).toEqual({ plan_brief: null, plan_brief_digest: null });
    await fx.setPlans(false);
    expect(sessionBriefFields(fx.f.state.snapshot(), coordinator!.id)).toEqual({});
    expect(sessionBriefFields(fx.f.state.snapshot(), randomUUID())).toEqual({});
  });

  it('tells an approval about large work only while the module is on, and points a role holder at its plan', async () => {
    const fx = fixture();
    const [coordinator, other] = fx.f.agents;
    const { slug } = await createPlan(fx);
    const snapshot = fx.f.state.snapshot();
    expect(planApprovalNote(snapshot, other!.addressId)).toMatch(/^Plans are on\. If the approved work is large .*A small change gets no plan\.$/);
    expect(planApprovalNote(snapshot, coordinator!.addressId)).toContain(`you already hold a role in plan ${slug}`);
    expect(fx.plans.approvalNote(other!.addressId)).toBe(planApprovalNote(snapshot, other!.addressId));
    await fx.setPlans(false);
    expect(planApprovalNote(fx.f.state.snapshot(), coordinator!.addressId)).toBeNull();
    expect(fx.plans.approvalNote(other!.addressId)).toBeNull();
  });

  it('keeps agent_self.plan and the self digest on the same text', async () => {
    const fx = fixture();
    await createPlan(fx);
    await fx.capability(0, 1);
    const self = (await fx.plans.selfPlan(fx.f.agents[0]!.addressId)) as { brief: string };
    expect(fx.plans.sessionBrief(fx.f.agents[0]!.id, { text: false })).toEqual({ plan_brief_digest: PlansService.briefDigest(self.brief) });
  });
});

describe('a wake carries the brief rendered at staging (D10)', () => {
  async function schedule(fx: ReturnType<typeof fixture>, prompt: string) {
    const id = randomUUID();
    const promptEnc = encrypt(prompt, fx.f.keyring);
    await mutateOwnerState(fx.f.owner, {
      kind: 'test.schedule',
      payload: { id },
      prepare: (ctx) => {
        const row = {
          id, name: 'Plan wake', targetAddressId: fx.f.agents[0]!.addressId, promptEnc, kind: 'once', atTime: at(-MINUTE),
          cronExpression: null, intervalMinutes: null, timezone: 'Europe/Berlin', enabled: 1, persistent: 0, progressTimeoutSeconds: 600,
          maxRecoveryAttempts: null, nextDueAt: at(-MINUTE), pauseReason: null, version: 1, deletedAt: null, createdBy: 'test', updatedBy: 'test',
          createdAt: at(-60 * MINUTE), updatedAt: at(-60 * MINUTE),
        };
        ctx.draft.upsert('agentSchedules', row as never);
        // The tick reads the prompt back through SQL, as production does.
        ctx.write(async (tx) => {
          await tx.insert(agentSchedules).values(row as never);
        });
        return null;
      },
    });
    return { id, promptEnc };
  }
  /** A regular wake goes only to a session whose receiver is attached (as `idleOnA` in quota-continue.test.ts). */
  async function receiverOn(fx: ReturnType<typeof fixture>) {
    const a = fx.f.agents[0]!, generation = randomUUID();
    await mutateOwnerState(fx.f.owner, {
      kind: 'test.receiver',
      payload: {},
      prepare: (ctx) => {
        stageUpdate(ctx, 'agentSessions', a.id, {
          activeTurnId: null,
          receiver: { generation, native_session_id: a.native, heartbeat_at: fx.f.now, probes: { peer: true }, failure: null },
        });
        return null;
      },
    });
    fx.f.presence.attach({ connectionId: randomUUID(), hostId: 94251, username: 'root', scope: { topic: 'receiver', session_id: a.id, binding_generation: 1, receiver_generation: generation } });
  }
  const wakes = (fx: ReturnType<typeof fixture>) => fx.f.state.snapshot().messages.all().filter((m) => m.kind === 'schedule');
  const body = (fx: ReturnType<typeof fixture>, id: string) =>
    decrypt(String((fx.f.fake.inserts.find((x) => (x.values as Record<string, unknown>).id === id)!.values as Record<string, unknown>).contentEnc), fx.f.keyring);

  it('appends the target brief to the stored prompt and leaves the stored prompt as written', async () => {
    const fx = fixture();
    await createPlan(fx);
    const { id, promptEnc } = await schedule(fx, 'Continue the plan.');
    await receiverOn(fx);
    await tickOwnedSchedules(fx.f.db, fx.f.keyring);
    const [message] = wakes(fx);
    expect(message).toBeTruthy();
    const brief = addressBrief(fx.f.state.snapshot(), fx.f.agents[0]!.addressId)!.brief;
    expect(body(fx, message!.id)).toBe(`Continue the plan.\n\n${brief}`);
    const stored = (fx.f.fake.tables.get(agentSchedules) ?? []).find((row) => row.id === id)!;
    expect(stored.promptEnc).toBe(promptEnc);
    const run = fx.f.state.snapshot().table('agentScheduleRuns').by('scheduleId', id)[0]!;
    expect(decrypt(String((fx.f.fake.inserts.find((x) => (x.values as Record<string, unknown>).id === run.id)!.values as Record<string, unknown>).promptEnc), fx.f.keyring)).toBe('Continue the plan.');
  });

  it('appends it to a watchdog recovery the agent armed, and keeps the armed continuation', async () => {
    const fx = fixture();
    await createPlan(fx);
    await receiverOn(fx);
    const a = fx.f.agents[0]!, dogs = new WatchdogsService(fx.f.db, fx.f.keyring);
    const armed = await dogs.enable({ target: `agent:${a.addressId}`, task_key: 'plan-task', continuation: 'Continue the plan task.', duration_seconds: 3600, progress_timeout_seconds: 600 }, `agent:${a.addressId}`, a.id);
    await dogs.activity(a.id, fx.f.token, { last_progress_at: fx.f.now, failure: 'crash' });
    const dog = fx.f.state.snapshot().table('agentWatchdogs').get(armed.id)!;
    expect(dog.status).toBe('recovering');
    await tickOwnedSchedules(fx.f.db, fx.f.keyring, new Date(Date.parse(fx.f.state.snapshot().table('agentSchedules').get(dog.scheduleId)!.nextDueAt!) + 1000));
    const [message] = wakes(fx);
    expect(message).toBeTruthy();
    const text = body(fx, message!.id);
    const brief = addressBrief(fx.f.state.snapshot(), a.addressId)!.brief;
    expect(text).toMatch(/^Watchdog recovery for task plan-task\. /);
    expect(text).toContain('\nContinue the plan task.\n\nPLAN/1 ');
    expect(text.endsWith(`\n\n${brief}`)).toBe(true);
    const stored = fx.f.fake.inserts.find((x) => (x.values as Record<string, unknown>).id === dog.scheduleId)!.values as Record<string, unknown>;
    expect(decrypt(String(stored.promptEnc), fx.f.keyring)).not.toContain('PLAN/1');
  });

  it('sends the stored prompt unchanged while the module is off', async () => {
    const fx = fixture();
    await createPlan(fx);
    await fx.setPlans(false);
    const { promptEnc } = await schedule(fx, 'Continue the plan.');
    await receiverOn(fx);
    await tickOwnedSchedules(fx.f.db, fx.f.keyring);
    const [message] = wakes(fx);
    expect(body(fx, message!.id)).toBe('Continue the plan.');
    expect((fx.f.fake.inserts.find((x) => (x.values as Record<string, unknown>).id === message!.id)!.values as Record<string, unknown>).contentEnc).toBe(promptEnc);
  });
});

describe('plan event notices (§4.4)', () => {
  it('derives a UUID-shaped, retry-stable notice id per plan event and address', () => {
    const a = planNoticeId('p', 7, 'addr');
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(planNoticeId('p', 7, 'addr')).toBe(a);
    expect(planNoticeId('p', 8, 'addr')).not.toBe(a);
    expect(planNoticeId('p', 7, 'other')).not.toBe(a);
  });

  it('tells a separate assignee that its step was reopened, with its own brief, and nobody for its own moves', async () => {
    const fx = fixture();
    const sent: Array<{ ids: string[]; content: string; id: string }> = [];
    const notify: PlanNotifier = async (ids, content, id) => void sent.push({ ids, content, id });
    const created = await createPlan(fx);
    const claimed = (await fx.as(1, (service, context) => service.step({ request_id: rid(), plan: created.slug, step: 'S1', action: 'claim' }, context))) as unknown as { claim_token: string };
    expect(claimed.claim_token).toBeTruthy();
    const step = () => fx.f.state.snapshot().table('planSteps').all().find((row) => row.stepKey === 'S1')!;
    const before = { id: step().id, status: step().status };
    // The assignee's own move: no notice.
    await mutateOwnerState(fx.f.owner, { kind: 'test.block', payload: {}, prepare: (ctx) => { stageUpdate(ctx, 'planSteps', before.id, { status: 'blocked' }); return null; } });
    expect(await noticeStepMoved(notify, fx.f.state.snapshot(), [before], fx.f.agents[1]!.addressId)).toBe(false);
    // The coordinator's move: the assignee hears of it.
    expect(await noticeStepMoved(notify, fx.f.state.snapshot(), [before], fx.f.agents[0]!.addressId)).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.ids).toEqual([fx.f.agents[1]!.addressId]);
    expect(sent[0]!.content).toMatch(/^PLAN\/1 notice: your step S1 was blocked\. Informational; no reply needed\.\nPLAN\/1 .* you: assignee/);
    expect(sent[0]!.content).toContain('Your steps: S1.');
    // Module off: nothing goes out.
    await fx.setPlans(false);
    expect(await noticeStepMoved(notify, fx.f.state.snapshot(), [before], fx.f.agents[0]!.addressId)).toBe(false);
  });

  // The notice id is per plan event and address: two notices of one commit would collapse into the first.
  it('tells an assignee of several steps moved by one call in one notice', async () => {
    const fx = fixture();
    const sent: Array<{ ids: string[]; content: string; id: string }> = [];
    const notify: PlanNotifier = async (ids, content, id) => void sent.push({ ids, content, id });
    const created = await createPlan(fx);
    const steps = () => fx.f.state.snapshot().table('planSteps').all().filter((row) => row.planId === created.plan_id).sort((a, b) => a.position - b.position);
    const keys = steps().slice(0, 2).map((row) => row.stepKey);
    expect(keys).toHaveLength(2);
    await fx.as(1, (service, context) => service.step({ request_id: rid(), plan: created.slug, action: 'claim', status: 'review', steps: keys.map((step) => ({ step, result: { summary: 'done', shas: ['abcdef1'] }, force: true })) }, context));
    const before = steps().map((row) => ({ id: row.id, status: row.status }));
    await fx.as(0, (service, context) => service.review({ request_id: rid(), plan: created.slug, coordinator_token: created.coordinator_token, steps: keys.map((step) => ({ step, expected_revision: 2, verdict: 'reject', evidence: 'no test' })) }, context));
    expect(await noticeStepMoved(notify, fx.f.state.snapshot(), before, fx.f.agents[0]!.addressId)).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.content).toContain(`PLAN/1 notice: your step ${keys[0]} was reopened. your step ${keys[1]} was reopened. Informational`);
  });
});
