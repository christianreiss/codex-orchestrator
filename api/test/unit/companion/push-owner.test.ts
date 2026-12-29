import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OwnerCompanionPush, itemResolution, questionChoices } from '../../../src/services/companion/push-owner.js';
import { fcmAndroidOptions } from '../../../src/services/companion/fcm.js';
import { notificationKind } from '../../../src/services/companion/summary.js';
import { encrypt } from '../../../src/security/secret-box.js';
import { agentEvents, companionDevices } from '../../../src/db/schema.js';
import { observeAdmissionInterest } from '../../../src/control-plane/state/admission-interest.js';
import { ownerRuntimeFor } from '../../../src/control-plane/state/runtime.js';
import { ownerWorkerFixture } from '../../helpers/owner-worker.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';
import type { StateSeed } from '../../../src/control-plane/state/catalog.js';
import type { RouteContext } from '../../../src/routes/index.js';

const NOW = '2026-11-29T10:00:00.000Z';
const ago = (s: number) => new Date(Date.parse(NOW) - s * 1000).toISOString();
const SESSION = '11111111-1111-4111-8111-111111111111';
const PROMPT = '22222222-2222-4222-8222-222222222222';
const NOTICE = '33333333-3333-4333-8333-333333333333';
const JOB = '44444444-4444-4444-8444-444444444444';
const keyring = testKeyring();
const tokenEnc = encrypt('fcm-token', keyring);
const digest = createHash('sha256').update(tokenEnc).digest('hex');
const env = { ...loadTestEnv(), COMPANION_FIREBASE_PROJECT_ID: 'test', COMPANION_FIREBASE_CREDENTIAL_FILE: '/not-read' };

interface Opts {
  protocol?: number;
  jobs?: Array<Record<string, unknown>>;
  request?: Record<string, unknown>;
  prompt?: Record<string, unknown>;
  notice?: Record<string, unknown>;
  follows?: boolean;
  settings?: Record<string, string>;
}
function job(over: Record<string, unknown>) {
  return { id: JOB, deviceId: 'device', state: 'sent', attempts: 1, createdAt: ago(120), nextAttemptAt: ago(120), expiresAt: '2026-11-29T11:00:00.000Z', targetId: SESSION, ...over };
}
function seed(o: Opts = {}): StateSeed {
  return {
    adminUsers: [{ id: 1, active: 1, accessLevel: 'owner', name: 'Chris' }],
    companionDevices: [{ id: 'device', userId: 1, eventCursor: 0, roomChangeCursor: 0, readSyncProtocol: 1, pushProtocol: o.protocol ?? 1, notifications: 1, revokedAt: null, expiresAt: '2999-01-01T00:00:00.000Z', pushTokenDigest: digest }],
    hosts: [{ id: 3, fqdn: 'build-02.example.org', internalRole: null, secure: 0 }],
    agentSessions: [{ id: SESSION, hostId: 3, engine: 'claude', launchName: 'Ada', endedAt: null, expiresAt: null }],
    companionFollows: o.follows === false ? [] : [{ deviceId: 'device', sessionId: SESSION }],
    insecureAuthRequests: [{ id: 7, hostId: 3, status: 'pending', requestIp: '10.0.0.9', requestedAt: ago(60), updatedAt: ago(5), resolvedAt: null, engine: 'claude', ...o.request }],
    agentPrompts: [{ id: PROMPT, sessionId: SESSION, eventId: 42, status: 'open', version: 2, answerMode: 'choice', answeredAt: null, expiresAt: null, ...o.prompt }],
    agentChatNotices: [{ id: NOTICE, sessionId: SESSION, severity: 'blocker', eventId: 43, resolvedAt: null, createdAt: ago(100), ...o.notice }],
    companionNotifications: o.jobs ?? [],
    versions: [
      { name: 'agent_portal_enabled', version: '1', updatedAt: NOW },
      { name: 'owner_portal_event_id', version: '0', updatedAt: NOW },
      ...Object.entries(o.settings ?? {}).map(([name, version]) => ({ name, version, updatedAt: NOW })),
    ],
  } as unknown as StateSeed;
}
const events: Record<number, Record<string, unknown>> = {
  41: { id: 41, sessionId: SESSION, eventType: 'assistant_message', createdAt: ago(60), payloadEnc: encrypt(JSON.stringify({ summary: 'Done.', text: 'full text' }), keyring) },
  42: {
    id: 42, sessionId: SESSION, eventType: 'waiting_input', createdAt: ago(60),
    payloadEnc: encrypt(JSON.stringify({ summary: 'Deploy now?', prompt_id: PROMPT, answer_mode: 'choice', choices: [{ label: 'Yes', value: 'yes' }, { label: 'No', value: 'no' }] }), keyring),
  },
};
async function harness(o: Opts = {}) {
  const f = await ownerWorkerFixture(seed(o));
  Object.assign(f.db, {
    select: () => ({
      from: (table: unknown) => ({
        where: async () => (table === companionDevices ? [{ token: tokenEnc }] : table === agentEvents ? Object.values(events).filter((e) => e.id === Number(/event:(\d+)/.exec(String((o.jobs?.[0] as { sourceKey?: string } | undefined)?.sourceKey))?.[1])) : []),
      }),
    }),
  });
  const send = vi.fn().mockResolvedValue('sent');
  const push = new OwnerCompanionPush({ db: f.db, env, keyring } as RouteContext, { configured: true, send } as never);
  return { f, push, send, snapshot: () => f.state.snapshot() };
}
const eligible = (push: OwnerCompanionPush, snapshot: unknown, j: unknown) =>
  (push as unknown as { eligible(s: unknown, j: unknown): unknown }).eligible(snapshot, j);
async function sent(o: Opts) {
  const h = await harness(o);
  await h.push.effect({ target: JOB } as never);
  await h.f.close();
  return h.send.mock.calls[0]?.[1] as Record<string, string> | undefined;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});
afterEach(() => vi.useRealTimers());

describe('companion push priorities and kinds (S4.2, S4.4)', () => {
  it('sends bookkeeping pushes NORMAL and collapses resolved by item', () => {
    for (const kind of ['read', 'room_read']) expect(fcmAndroidOptions({ kind }, 60)).toEqual({ priority: 'NORMAL', ttl: '60s' });
    expect(fcmAndroidOptions({ kind: 'resolved', item_id: '7' }, 5)).toEqual({ priority: 'NORMAL', ttl: '5s', collapse_key: 'resolved:7' });
    for (const kind of ['approval', 'question', 'reply', 'attention', 'room', 'quota'])
      expect(fcmAndroidOptions({ kind }, -3)).toEqual({ priority: 'HIGH', ttl: '0s' });
  });
  it('pushes an answer_mode prompt as question only for protocol 2, followed or not', () => {
    const payload = { answer_mode: 'both' };
    expect(notificationKind('waiting_input', false, payload)).toBeNull();
    expect(notificationKind('waiting_input', true, payload)).toBe('reply');
    expect(notificationKind('waiting_input', false, payload, 1)).toBeNull();
    expect(notificationKind('waiting_input', false, payload, 2)).toBe('question');
    expect(notificationKind('waiting_input', true, payload, 2)).toBe('question');
    expect(notificationKind('waiting_input', false, {}, 2)).toBe('attention');
    expect(notificationKind('assistant_message', true, {}, 2)).toBe('reply');
  });
  it('bounds question choices to one to three labels', () => {
    expect(questionChoices({ choices: [{ label: 'Yes' }, { label: 'No' }] })).toBe('["Yes","No"]');
    expect(questionChoices({ options: ['a', 'b', 'c', 'd'] })).toBeNull();
    expect(questionChoices({})).toBeNull();
  });
  it('gates question and resolved jobs to protocol 2 devices', async () => {
    for (const [protocol, ok] of [[1, false], [2, true]] as const) {
      const h = await harness({ protocol, follows: false });
      const question = { ...job({ kind: 'question', sourceKey: 'event:42', state: 'pending' }) };
      const resolved = { ...job({ kind: 'resolved', sourceKey: 'resolved:approval:7', targetId: '3', state: 'pending' }) };
      expect(!!eligible(h.push, h.snapshot(), question)).toBe(ok);
      expect(!!eligible(h.push, h.snapshot(), resolved)).toBe(ok);
      await h.f.close();
    }
  });
});

describe('resolved pushes (S4.1)', () => {
  const approvalJob = job({ kind: 'approval', sourceKey: 'approval:7', targetId: '7' });
  const keys = async (o: Opts) => {
    const h = await harness(o);
    const work = h.push.obligations(h.snapshot()).filter((w) => w.key.startsWith('resolved:'));
    await h.f.close();
    return work.map((w) => w.key);
  };
  it('schedules one per shown item that left pending, only for protocol 2', async () => {
    const resolved = { request: { status: 'approved', resolvedAt: ago(1) } };
    expect(await keys({ protocol: 2, jobs: [approvalJob], ...resolved })).toEqual([`resolved:device:${JOB}`]);
    expect(await keys({ protocol: 1, jobs: [approvalJob], ...resolved })).toEqual([]);
    expect(await keys({ protocol: 2, jobs: [approvalJob] })).toEqual([]);
    expect(await keys({ protocol: 2, jobs: [{ ...approvalJob, state: 'canceled' }], ...resolved })).toEqual([]);
    const done = job({ id: '55555555-5555-4555-8555-555555555555', kind: 'resolved', sourceKey: 'resolved:approval:7', targetId: '3' });
    expect(await keys({ protocol: 2, jobs: [approvalJob, done], ...resolved })).toEqual([]);
  });
  it('leaves the notification of a request alone while its host still waits, whatever the stored row says', async () => {
    const h = await harness({ protocol: 2, jobs: [approvalJob], request: { requestedAt: ago(90), updatedAt: ago(90) } });
    const resolved = () => h.push.obligations(h.snapshot()).filter((w) => w.key.startsWith('resolved:'));
    observeAdmissionInterest(ownerRuntimeFor(h.f.db), 7);
    expect(resolved()).toEqual([]);
    vi.setSystemTime(Date.parse(NOW) + 31_000);
    expect(resolved()).toHaveLength(1);
    await h.f.close();
  });
  it('pushes a waiting request whether or not the fleet window is open (a rescue medium asks all the same)', async () => {
    for (const settings of [undefined, { insecure_fleet_window_until: '2026-11-29T12:00:00.000Z' }]) {
      const h = await harness({ settings });
      expect(h.push.obligations(h.snapshot()).map((w) => w.key)).toContain('approval:device:7');
      await h.f.close();
    }
  });
  it('covers answered or removed prompts and resolved notices', async () => {
    const promptJob = job({ kind: 'reply', sourceKey: 'event:42' });
    expect(await keys({ protocol: 2, jobs: [promptJob] })).toEqual([]);
    expect(await keys({ protocol: 2, jobs: [promptJob], prompt: { status: 'answered', answeredAt: ago(1) } })).toEqual([`resolved:device:${JOB}`]);
    expect(await keys({ protocol: 2, jobs: [promptJob], prompt: { status: 'expired', expiresAt: ago(1) } })).toEqual([`resolved:device:${JOB}`]);
    const noticeJob = job({ kind: 'reply', sourceKey: `notice:${NOTICE}:blocker` });
    expect(await keys({ protocol: 2, jobs: [noticeJob] })).toEqual([]);
    expect(await keys({ protocol: 2, jobs: [noticeJob], notice: { resolvedAt: ago(1) } })).toEqual([`resolved:device:${JOB}`]);
  });
  it('derives resolutions', async () => {
    const h = await harness({ prompt: { status: 'answered', answeredAt: ago(2) }, request: { status: 'denied', resolvedAt: ago(3) }, notice: { resolvedAt: ago(4) } });
    const s = h.snapshot();
    expect(itemResolution(s, 'approval', '7', NOW)).toEqual({ resolution: 'denied', resolvedAt: ago(3) });
    expect(itemResolution(s, 'approval', '99', NOW)).toEqual({ resolution: 'expired', resolvedAt: NOW });
    expect(itemResolution(s, 'prompt', PROMPT, NOW)).toEqual({ resolution: 'answered', resolvedAt: ago(2) });
    expect(itemResolution(s, 'prompt', 'gone', NOW)).toEqual({ resolution: 'withdrawn', resolvedAt: NOW });
    expect(itemResolution(s, 'notice', NOTICE, NOW)).toEqual({ resolution: 'handled', resolvedAt: ago(4) });
    await h.f.close();
  });
  it('sends the resolved payload with the host as target for approvals', async () => {
    const data = await sent({
      protocol: 2,
      request: { status: 'approved', resolvedAt: ago(1) },
      jobs: [job({ kind: 'resolved', sourceKey: 'resolved:approval:7', targetId: '3', state: 'outbox' })],
    });
    expect(data).toEqual({ notification_id: JOB, device_id: 'device', kind: 'resolved', target_id: '3', ref: 'approval', item_id: '7', resolution: 'approved', resolved_at: ago(1) });
  });
  it('cancels a resolved job whose item is pending again', async () => {
    expect(await sent({ protocol: 2, jobs: [job({ kind: 'resolved', sourceKey: `resolved:prompt:${PROMPT}`, state: 'outbox' })] })).toBeUndefined();
  });
});

describe('push payloads for a 0.10.2 device (protocol 1) keep their shape', () => {
  it('reply payload is unchanged', async () => {
    expect(await sent({ jobs: [job({ kind: 'reply', sourceKey: 'event:41', state: 'outbox' })] })).toEqual({
      notification_id: JOB, device_id: 'device', kind: 'reply', target_id: SESSION, summary: 'Done.', event_cursor: '41',
      conversation_key: `agent:${SESSION}`, agent_id: SESSION, agent_name: 'Ada', sender_name: 'Ada', engine: 'claude', event_id: '41', ts: ago(60),
    });
  });
  it('question reply keeps every old key and only adds prompt_version and choices', async () => {
    const data = await sent({ jobs: [job({ kind: 'reply', sourceKey: 'event:42', state: 'outbox' })] });
    expect(data).toEqual({
      notification_id: JOB, device_id: 'device', kind: 'reply', target_id: SESSION, summary: 'Deploy now?', event_cursor: '42',
      conversation_key: `agent:${SESSION}`, agent_id: SESSION, agent_name: 'Ada', sender_name: 'Ada', engine: 'claude', event_id: '42', ts: ago(60),
      prompt_id: PROMPT, answer_mode: 'choice', options: JSON.stringify([{ id: 'yes', label: 'Yes' }, { id: 'no', label: 'No' }]),
      prompt_version: '2', choices: '["Yes","No"]',
    });
  });
  it('approval payload keeps every old key and adds host context', async () => {
    expect(await sent({ jobs: [job({ kind: 'approval', sourceKey: 'approval:7', targetId: '7', state: 'outbox' })] })).toEqual({
      notification_id: JOB, device_id: 'device', kind: 'approval', target_id: '7',
      fqdn: 'build-02.example.org', request_ip: '10.0.0.9', engine: 'claude', requested_at: ago(60), expires_at: new Date(Date.parse(ago(60)) + 300_000).toISOString(),
    });
  });
  it('a protocol 2 question carries the same prompt fields', async () => {
    const data = await sent({ protocol: 2, follows: false, jobs: [job({ kind: 'question', sourceKey: 'event:42', state: 'outbox' })] });
    expect(data).toMatchObject({ kind: 'question', prompt_id: PROMPT, prompt_version: '2', answer_mode: 'choice', choices: '["Yes","No"]' });
  });
});
