import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { inArray } from 'drizzle-orm';
import { agentBusMessages, agentFreshStartGrants } from '../../../src/db/schema.js';
import { countNeedsFreshStart, needsFreshStartPredicate } from '../../../src/services/agent-messaging/fresh-start-queue.js';
import { getTestDb, type TestDb } from '../../helpers/test-db.js';

const handle = await getTestDb();
const NULLABLE = [
  'replyToMessageId', 'redriveOfMessageId', 'senderName', 'targetName', 'requestedTarget', 'senderSessionId',
  'targetSessionId', 'presenceNoticeKey', 'coalesceKey', 'relatedWorkId', 'forwardedMessageId', 'forwardedEnc',
  'connectorGrantId', 'eventFirstAt', 'eventLastAt', 'digestId', 'supersededById', 'presentedAt', 'workKind',
  'taskResultStatus', 'leaseOwner', 'leaseUntil', 'claimId', 'ownerInstanceId', 'relayGeneration',
  'targetBindingGeneration', 'deliverySessionId', 'deliveryUpstreamSessionId', 'quotaEmulationWait', 'lastErrorCode',
  'lastErrorEnc', 'cancelRequestedAt', 'acceptedAt', 'ambiguousAt', 'deadAt', 'expiredAt', 'canceledAt', 'completedAt',
];
const at = '2026-07-31T00:00:01.000Z';
function row(overrides: Record<string, unknown>) {
  const id = randomUUID();
  return {
    id, dispatchOrder: undefined, conversationId: randomUUID(), sequence: 1, senderAddressId: randomUUID(), targetAddressId: randomUUID(),
    sourceEngine: 'codex', targetEngine: 'codex', kind: 'request', deliveryClass: 'information', deliveryTiming: 'after_turn',
    awaitingPresence: 0, eventCount: 1, executionContractVersion: 2, executionVersion: 1, ownershipMode: 'connection',
    contentEnc: 'x', contentBytes: 1, clientMessageId: id, status: 'dead', attempts: 1, nextAttemptAt: at, expiresAt: at,
    ...Object.fromEntries(NULLABLE.map((name) => [name, null])),
    workKind: 'request', lastErrorCode: 'native_transcript_missing', createdAt: at, updatedAt: at, ...overrides,
  };
}

describe.skipIf(!handle)('work waiting for a fresh-start approval', () => {
  let db: TestDb;
  const ids: string[] = [];
  const add = async (overrides: Record<string, unknown>) => {
    const r = row(overrides);
    ids.push(r.id);
    await db.insert(agentBusMessages).values(r as never);
    return r.id;
  };
  beforeAll(() => { db = handle!.db; });
  afterAll(async () => {
    if (db && ids.length) {
      await db.delete(agentFreshStartGrants).where(inArray(agentFreshStartGrants.messageId, ids));
      await db.delete(agentBusMessages).where(inArray(agentBusMessages.id, ids));
    }
    await handle?.pool.end();
  });

  it('counts only settled work with a missing transcript and no grant, and the filter agrees', async () => {
    const before = await countNeedsFreshStart(db);
    const dead = await add({ status: 'dead' });
    const ambiguous = await add({ status: 'ambiguous' });
    await add({ status: 'queued' });
    await add({ status: 'dead', lastErrorCode: 'relay_instance_lost' });
    await add({ status: 'dead', workKind: null, kind: 'message' });
    await add({ status: 'dead', kind: 'schedule' });
    const granted = await add({ status: 'dead' });
    await db.insert(agentFreshStartGrants).values({ messageId: granted, targetAddressId: randomUUID(), bindingGeneration: 1, executionVersion: 2, reason: 'ok', approvedBy: 'admin:1', createdAt: at });

    expect(await countNeedsFreshStart(db)).toBe(before + 2);
    const listed = (await db.select({ id: agentBusMessages.id }).from(agentBusMessages).where(needsFreshStartPredicate())).map((r) => r.id);
    expect(listed).toEqual(expect.arrayContaining([dead, ambiguous]));
    expect(listed).not.toContain(granted);
  });
});
