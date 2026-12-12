import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import mysql from 'mysql2/promise';
import { and, eq, inArray, or } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/mysql2';
import { expect, it, vi } from 'vitest';
import * as schema from '../../../src/db/schema.js';
import { createOwnedControlPlane } from '../../../src/control-plane/bootstrap.js';
import { mutateOwnerState } from '../../../src/control-plane/state/runtime.js';
import { encrypt } from '../../../src/security/secret-box.js';
import { requestRetentionRun, retentionStatus } from '../../../src/services/server-retention/admin.js';
import { noteExternalReceipt, runOwnerHistoryRetention } from '../../../src/services/server-retention/owner.js';
import { runOwnerPortalRetention } from '../../../src/services/server-retention/portal-owner.js';
import { DEFAULT_SERVER_RETENTION, RETENTION_POLICY_KEY, RETENTION_RUN_KEY } from '../../../src/services/server-retention/policy.js';
import { readDbConfig } from '../../helpers/test-db.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';

const config = readDbConfig();
it.skipIf(!config)('batches staggered internal receipt deadlines while honoring external deadlines, manual runs and late protection', async () => {
  const pool = mysql.createPool({ ...config!, connectionLimit: 4 });
  const db = drizzle(pool, { schema, mode: 'default' });
  const env = { ...loadTestEnv(), DB_DATABASE: String(config!.database) }, keyring = testKeyring();
  const base = Date.UTC(2001, 0, 1), day = 86_400_000;
  const principal = 'receipt-batches:' + randomUUID(), epoch = randomUUID(), effectId = randomUUID(), runId = randomUUID();
  const settings = [RETENTION_POLICY_KEY, RETENTION_RUN_KEY];
  const previous = await db.select().from(schema.versions).where(inArray(schema.versions.name, settings));
  const receipts = schema.controlPlaneCommandReceipts;
  const receipt = (replayClass: string, due: number) => ({
    principal, requestId: randomUUID(), kind: 'fixture.receipt', replayClass, ownerEpoch: epoch,
    sequence: 0n, requestDigest: 'a'.repeat(64), resultState: 'available', resultEnc: encrypt('42', keyring),
    createdAt: new Date(base - (replayClass === 'internal' ? 7 : 14) * day + due).toISOString(),
  });
  const internal = Array.from({ length: 89 }, (_, i) => receipt('internal', (i + 1) * 1000));
  const external = receipt('external', 97_125), legacy = receipt('legacy', 109_625);
  const manual = receipt('internal', 125_000), stillYoung = receipt('internal', 126_000), protectedId = internal[87]!.requestId;
  const stateOf = async (id: string) => (await db.select({ state: receipts.resultState }).from(receipts)
    .where(and(eq(receipts.principal, principal), eq(receipts.requestId, id))))[0]?.state;
  let plane: Awaited<ReturnType<typeof createOwnedControlPlane>> | undefined;
  try {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(base);
    await db.delete(schema.versions).where(inArray(schema.versions.name, settings));
    await db.insert(schema.versions).values({ name: RETENTION_POLICY_KEY,
      version: JSON.stringify({ ...DEFAULT_SERVER_RETENTION, armed: true }), updatedAt: new Date().toISOString() });
    await db.insert(receipts).values([...internal, external, legacy, manual, stillYoung]);
    plane = await createOwnedControlPlane({ pool, handle: db, env, keyring, error(err) { throw err; } });
    const owner = plane.runtime, index = plane.retention, connection = plane.ownership.heldConnection();
    const commit = vi.spyOn(connection, 'commit'), query = vi.spyOn(connection, 'query'), execute = vi.spyOn(connection, 'execute');
    const next = () => index.obligations().find(item => item.key === 'history:receipts')?.dueAt;
    const sweep = () => runOwnerHistoryRetention(db, owner, 'receipts', env, 'worker');
    const runAtDeadline = async (expected: number, rows: number) => {
      expect(next()).toBe(base + expected);
      vi.setSystemTime(base + expected);
      const before = commit.mock.calls.length;
      expect(await sweep()).toBe(rows);
      expect(commit.mock.calls.length - before).toBe(1);
    };

    await runAtDeadline(1_000, 1); // The indexed boot clock has only the first key.
    await runAtDeadline(30_000, 29);
    expect(await stateOf(internal[30]!.requestId)).toBe('available');
    expect(await stateOf(external.requestId)).toBe('available');
    await runAtDeadline(60_000, 30);

    // The candidate page is already warm when a new unfinished effect protects one key.
    vi.setSystemTime(base + 88_500);
    await mutateOwnerState(owner, { kind: 'fixture.protect', payload: {}, prepare(ctx) {
      const row = { id: effectId, principal, requestId: protectedId, kind: 'fixture', target: 'fixture',
        status: 'pending', attempts: 0, availableAt: new Date(base + day).toISOString(),
        createdAt: new Date().toISOString(), completedAt: null };
      ctx.draft.upsert('controlPlaneOutbox', row);
      ctx.write(tx => tx.insert(schema.controlPlaneOutbox).values({ ...row, payloadEnc: encrypt('{}', keyring) }));
      return null;
    } });
    await runAtDeadline(90_000, 28);
    expect(await stateOf(protectedId)).toBe('available');
    const deletes = [...query.mock.calls, ...execute.mock.calls].map(([q]) => typeof q === 'string' ? q : q.sql)
      .filter(q => /DELETE FROM control_plane_command_receipts/i.test(q));
    expect(deletes).toHaveLength(4); // One cold wake and three warm batches delete 88 rows.
    // The parked key wakes only when the protecting effect changes.
    await runAtDeadline(97_125, 1);
    expect(await stateOf(external.requestId)).toBe('expired');
    expect(await stateOf(legacy.requestId)).toBe('available');
    await runAtDeadline(109_625, 1);
    expect(await stateOf(legacy.requestId)).toBe('expired');
    expect(next()).toBe(base + 150_000);

    vi.setSystemTime(base + 125_000);
    await requestRetentionRun(db, { client_request_id: runId, expected_revision: retentionStatus(db).revision });
    expect(next()).toBeLessThanOrEqual(Date.now());
    expect(await sweep()).toBe(1);
    expect(await stateOf(manual.requestId)).toBeUndefined();
    expect(await stateOf(stillYoung.requestId)).toBe('available');
    expect(retentionStatus(db).run).toMatchObject({ id: runId, counts: { receipts: 1 } });

    vi.setSystemTime(base + 130_000);
    await mutateOwnerState(owner, { kind: 'fixture.release', payload: {}, prepare(ctx) {
      ctx.draft.remove('controlPlaneOutbox', effectId);
      ctx.write(tx => tx.update(schema.controlPlaneOutbox).set({ status: 'done', completedAt: new Date().toISOString() })
        .where(eq(schema.controlPlaneOutbox.id, effectId)));
      return null;
    } });
    expect(next()).toBeLessThanOrEqual(Date.now());
    expect(await sweep()).toBe(2);
    expect(await stateOf(protectedId)).toBeUndefined();
  } finally {
    vi.useRealTimers();
    await plane?.close();
    await db.delete(schema.controlPlaneOutbox).where(eq(schema.controlPlaneOutbox.id, effectId));
    await db.delete(receipts).where(or(eq(receipts.principal, principal), eq(receipts.requestId, runId)));
    await db.delete(schema.versions).where(inArray(schema.versions.name, settings));
    if (previous.length) await db.insert(schema.versions).values(previous);
    await pool.end();
  }
}, 30_000);

it.skipIf(!config).each([
  { workload: 'a parked guard', externalDue: 30_250, offsets: [1_000, 10_000, 12_000], guard: true, olderResults: 100 },
  { workload: 'an internal deadline just after the boundary', externalDue: 31_500, offsets: [1_000, 10_000, 30_500], guard: false, olderResults: 100 },
  { workload: 'two full internal pages', externalDue: 31_500, offsets: Array.from({ length: 200 }, (_, i) => (Math.floor(i / 10) + 1) * 1000), guard: false, olderResults: 100 },
  { workload: 'five minutes at 1.5 internal rows per second', externalDue: 360_250, offsets: Array.from({ length: 450 }, (_, i) => Math.round((i + 1) * 2000 / 3)), guard: false, olderResults: 0 },
])('keeps the external deadline at +$externalDue ms with $workload', async ({ externalDue, offsets, guard, olderResults }) => {
  const pool = mysql.createPool({ ...config!, connectionLimit: 4 });
  const db = drizzle(pool, { schema, mode: 'default' });
  const env = { ...loadTestEnv(), DB_DATABASE: String(config!.database) }, keyring = testKeyring();
  const base = Date.UTC(2001, 0, 1), principal = 'receipt-yield:' + randomUUID(), epoch = randomUUID();
  const settings = [RETENTION_POLICY_KEY, RETENTION_RUN_KEY];
  const previous = await db.select().from(schema.versions).where(inArray(schema.versions.name, settings));
  const receipts = schema.controlPlaneCommandReceipts;
  const resultEnc = encrypt('42', keyring);
  const receipt = (replayClass: string, due: number) => ({
    principal, requestId: randomUUID(), kind: 'fixture.receipt', replayClass, ownerEpoch: epoch, resultEnc,
    sequence: 0n, requestDigest: 'a'.repeat(64), resultState: 'available',
    createdAt: new Date(base - (replayClass === 'internal' ? 7 : 14) * 86_400_000 + due).toISOString(),
  });
  const internal = offsets.map(due => receipt('internal', due));
  const targets = [receipt('external', externalDue), receipt('legacy', externalDue)];
  const protectedId = internal[0]!.requestId, effectId = randomUUID();
  let plane: Awaited<ReturnType<typeof createOwnedControlPlane>> | undefined;
  try {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(base);
    await db.delete(schema.versions).where(inArray(schema.versions.name, settings));
    await db.insert(schema.versions).values({ name: RETENTION_POLICY_KEY, updatedAt: new Date().toISOString(),
      version: JSON.stringify({ ...DEFAULT_SERVER_RETENTION, armed: true }) });
    const older = Array.from({ length: olderResults }, () => receipt('legacy', -60_000));
    await db.insert(receipts).values([...older, ...targets, ...internal]);
    if (guard) await db.insert(schema.controlPlaneOutbox).values({
      id: effectId, principal, requestId: protectedId, kind: 'fixture', target: 'fixture',
      payloadEnc: resultEnc, availableAt: new Date(base + 86_400_000).toISOString(), createdAt: new Date().toISOString(),
    });
    plane = await createOwnedControlPlane({ pool, handle: db, env, keyring, error(err) { throw err; } });
    const commit = vi.spyOn(plane.ownership.heldConnection(), 'commit');
    const next = () => plane!.retention.obligations().find(item => item.key === 'history:receipts')?.dueAt;
    const sweep = () => runOwnerHistoryRetention(db, plane!.runtime, 'receipts', env, 'worker');
    const due = base + externalDue;
    let wakes = 0;
    while (next() !== undefined && next()! < due) {
      expect(++wakes).toBeLessThan(500);
      vi.setSystemTime(Math.max(Date.now(), next()!));
      expect(await sweep()).toBeLessThanOrEqual(100);
    }
    expect(next()).toBe(due);
    if (olderResults === 0) {
      expect(commit.mock.calls.length).toBe(wakes);
      process.stdout.write(`${JSON.stringify({ rows: offsets.length, commits: wakes })}\n`);
      expect(wakes).toBeLessThan(100); // The former per-deadline schedule made 301 commits.
    }
    const targetStates = async () => (await db.select({ state: receipts.resultState }).from(receipts)
      .where(and(eq(receipts.principal, principal), inArray(receipts.requestId, targets.map(row => row.requestId))))).map(row => row.state);
    expect(await targetStates()).toEqual(['available', 'available']);
    vi.setSystemTime(due);
    expect(await sweep()).toBeGreaterThanOrEqual(2);
    expect(await targetStates()).toEqual(['expired', 'expired']);
    while (next() !== undefined && next()! <= due + 30_000) {
      vi.setSystemTime(Math.max(Date.now(), next()!));
      expect(await sweep()).toBeLessThanOrEqual(100);
    }
    const remaining = await db.select({ id: receipts.requestId }).from(receipts)
      .where(and(eq(receipts.principal, principal), eq(receipts.replayClass, 'internal')));
    expect(remaining).toEqual(guard ? [{ id: protectedId }] : []);
  } finally {
    vi.useRealTimers();
    await plane?.close();
    await db.delete(schema.controlPlaneOutbox).where(eq(schema.controlPlaneOutbox.id, effectId));
    await db.delete(receipts).where(eq(receipts.principal, principal));
    await db.delete(schema.versions).where(inArray(schema.versions.name, settings));
    if (previous.length) await db.insert(schema.versions).values(previous);
    await pool.end();
  }
}, 30_000);

// A local measurement can supply anonymized offsets. CI uses a reproducible
// uneven stream of one to two deadlines per second and two external expiries.
const measuredTiming = process.env.TEST_RECEIPT_TIMING_FIXTURE;
const timing: { internal: number[]; external: number[]; protectedExternal: number } = measuredTiming
  ? JSON.parse(readFileSync(measuredTiming, 'utf8'))
  : { internal: Array.from({ length: 600 }, (_, i) => (i + 1) * 640 + (i * 137) % 371),
      external: [157_125, 259_375, 409_625], protectedExternal: 101 };

it.skipIf(!config).each(['field', 'saturated', 'adjacent deadlines', 'early external', 'slow commit', 'clock rollback', 'historical UTC offset', 'released external guard', 'invalidated page'] as const)(
  'bounds worker transactions with parked external messages and %s timing', async workload => {
    const pool = mysql.createPool({ ...config!, connectionLimit: 4 });
    const db = drizzle(pool, { schema, mode: 'default' });
    const env = { ...loadTestEnv(), DB_DATABASE: String(config!.database) }, keyring = testKeyring();
    const base = Date.UTC(2001, 0, 1), time = (ms: number) => new Date(base + ms).toISOString();
    const principal = 'receipt-timing:' + randomUUID(), epoch = randomUUID(), conversation = randomUUID();
    const settings = [RETENTION_POLICY_KEY, RETENTION_RUN_KEY];
    const previous = await db.select().from(schema.versions).where(inArray(schema.versions.name, settings));
    const receipts = schema.controlPlaneCommandReceipts, resultEnc = encrypt('42', keyring);
    const receipt = (replayClass: string, due: number) => ({
      principal, requestId: randomUUID(), kind: 'fixture.receipt', replayClass, ownerEpoch: epoch, resultEnc,
      sequence: 0n, requestDigest: 'a'.repeat(64), resultState: 'available',
      createdAt: time(due - (replayClass === 'internal' ? 7 : 14) * 86_400_000),
    });
    const internalOffsets = workload === 'field' ? timing.internal : workload === 'historical UTC offset' ? [30_000] : Array.from({ length: workload === 'saturated' ? 300 : 200 },
      (_, i) => workload === 'saturated' ? 30_000 : 25_000 + i * 20);
    // For these cases merging +30s and +30.250s would exceed the first row's
    // 30-second allowance. A slow COMMIT can also make a later expiry urgent.
    if (['early external', 'clock rollback', 'invalidated page'].includes(workload)) internalOffsets[0] = 1;
    const externalOffsets = workload === 'field' ? timing.external : workload === 'saturated' ? Array<number>(300).fill(30_000)
      : [workload === 'historical UTC offset' ? 60_250 : workload === 'slow commit' ? 31_250 : 30_250];
    const internal = internalOffsets.map(v => receipt('internal', v));
    if (workload === 'historical UTC offset') internal[0]!.createdAt = internal[0]!.createdAt.replace('Z', '+00:00');
    const external = externalOffsets.map((v, i) => receipt(i % 2 ? 'legacy' : 'external', v));
    const held = Array.from({ length: timing.protectedExternal }, () => receipt('legacy', -60_000));
    let plane: Awaited<ReturnType<typeof createOwnedControlPlane>> | undefined;
    try {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(base);
      await db.delete(schema.versions).where(inArray(schema.versions.name, settings));
      await db.insert(schema.versions).values({ name: RETENTION_POLICY_KEY, updatedAt: time(0),
        version: JSON.stringify({ ...DEFAULT_SERVER_RETENTION, armed: true }) });
      await db.insert(receipts).values([...held, ...external, ...internal]);
      await db.insert(schema.agentBusMessages).values(held.map((row, i) => ({
        id: randomUUID(), conversationId: conversation, sequence: i + 1, senderAddressId: epoch, targetAddressId: conversation,
        sourceEngine: 'codex', targetEngine: 'claude', clientMessageId: row.requestId, contentEnc: resultEnc, contentBytes: 2,
        status: 'queued', nextAttemptAt: time(3600_000), expiresAt: time(86_400_000), createdAt: time(0), updatedAt: time(0),
      })));
      plane = await createOwnedControlPlane({ pool, handle: db, env, keyring, error(err) { throw err; } });
      const connection = plane.ownership.heldConnection(), originalCommit = connection.commit.bind(connection);
      const commit = vi.spyOn(connection, 'commit');
      const query = vi.spyOn(connection, 'query'), execute = vi.spyOn(connection, 'execute');
      const sweep = () => runOwnerHistoryRetention(db, plane!.runtime, 'receipts', env, 'worker');
      const next = () => plane!.retention.obligations().find(item => item.key === 'history:receipts')?.dueAt;
      const sqlCount = (verb: string) => [...query.mock.calls, ...execute.mock.calls].filter(([q]) =>
        (typeof q === 'string' ? q : q.sql).startsWith(verb)).length;
      const counts = async () => {
        const rows = await db.select({ id: receipts.requestId, cls: receipts.replayClass, state: receipts.resultState })
          .from(receipts).where(eq(receipts.principal, principal));
        return { deleted: internal.length - rows.filter(row => row.cls === 'internal').length,
          expired: rows.filter(row => row.state === 'expired').length,
          pinned: rows.filter(row => row.state === 'available' && held.some(h => h.requestId === row.id)).length };
      };
      const expiries: number[] = [];
      const wakeTimes = new Set<number>();
      let released = 0, steps = 0;
      while (next() !== undefined && next()! <= base + 300_000) {
        expect(++steps).toBeLessThan(400);
        if (workload === 'released external guard' && !released && next()! >= base + 29_000) {
          vi.setSystemTime(base + 29_000);
          const first = held.map(row => row.requestId).sort()[0]!;
          await mutateOwnerState(plane.runtime, { kind: 'fixture.finish-message', payload: {}, prepare(ctx) {
            const message = ctx.snapshot.messages.all().find(row => row.clientMessageId === first)!;
            const result = { status: 'completed', completedAt: time(29_000) };
            ctx.draft.upsert('agentBusMessages', { ...message, ...result });
            ctx.write(tx => tx.update(schema.agentBusMessages).set(result).where(eq(schema.agentBusMessages.id, message.id)));
            return null;
          } });
          expect(next()).toBeLessThanOrEqual(Date.now());
          released = 1;
        }
        const ms = Math.max(Date.now(), next()!) - base;
        vi.setSystemTime(base + ms);
        wakeTimes.add(ms);
        if (workload === 'invalidated page' && ms === 30_000) {
          commit.mockImplementationOnce(async () => {
            await originalCommit();
            // A concurrent durable append invalidates the page staged before this ACK.
            noteExternalReceipt(plane!.retention, time(0), plane!.runtime.state.snapshot());
          });
        }
        if (workload === 'slow commit' && ms === 30_000) {
          commit.mockImplementationOnce(async () => {
            await originalCommit();
            vi.setSystemTime(base + 30_700);
          });
        }
        const before = sqlCount('UPDATE control_plane_command_receipts');
        if (workload === 'field') {
          const work = plane.retention.obligations().find(item => item.key === 'history:receipts')!;
          await runOwnerPortalRetention(db, plane.runtime, env, work);
        } else expect(await sweep()).toBeLessThanOrEqual(100);
        if (sqlCount('UPDATE control_plane_command_receipts') > before) expiries.push(ms);
        if (workload === 'clock rollback' && ms === 30_000) {
          expect((await counts()).deleted).toBe(100);
          vi.setSystemTime(base + 20_000);
          expect(await sweep()).toBe(0);
          expect((await counts()).deleted).toBe(100);
          vi.setSystemTime(base + 30_000);
        }
        if ((workload === 'early external' || workload === 'slow commit') && ms === externalOffsets[0])
          expect(await counts()).toEqual({ deleted: 100, expired: 1, pinned: 101 });
        if (workload === 'invalidated page' && ms === 30_250) expect((await counts()).deleted).toBe(100);
        if (workload === 'released external guard' && ms === 29_000)
          expect(await counts()).toEqual({ deleted: 0, expired: 1, pinned: 100 });
        if (workload === 'adjacent deadlines' && ms === externalOffsets[0])
          expect(await counts()).toEqual({ deleted: 99, expired: 1, pinned: 101 });
        if (workload === 'saturated' && (ms === 30_000 || ms === 31_000)) {
          const { deleted, expired } = await counts();
          // One guarded key shares a page with the first 99 external results.
          expect(expired).toBeGreaterThanOrEqual(ms === 30_000 ? 99 : 149);
          expect(deleted).toBeGreaterThanOrEqual(ms === 30_000 ? 0 : 50);
          expect(deleted + expired).toBe(ms === 30_000 ? 100 : 200);
        }
      }
      if (workload === 'invalidated page') expect(wakeTimes.has(30_250)).toBe(true);
      if (workload === 'adjacent deadlines') expect(wakeTimes.has(30_000)).toBe(false);
      if (workload === 'historical UTC offset') expect(wakeTimes.has(60_000)).toBe(true);
      if (['early external', 'clock rollback', 'slow commit'].includes(workload)) expect(wakeTimes.has(30_000)).toBe(true);
      const totals = await counts(), seen = externalOffsets.filter(v => v <= 300_000);
      expect(totals).toEqual({ deleted: internalOffsets.filter(v => v <= 300_000).length, expired: seen.length + released, pinned: 101 - released });
      if (!['saturated', 'clock rollback', 'invalidated page'].includes(workload)) expect(expiries).toEqual(released ? [29_000, ...seen] : seen);
      if (workload === 'field') {
        const deletes = sqlCount('DELETE FROM control_plane_command_receipts');
        expect(deletes).toBeLessThan(30);
        expect(commit.mock.calls.length).toBe(steps);
        process.stdout.write(`${JSON.stringify({ ...totals, commits: steps, deletes, expiries })}\n`);
      }
    } finally {
      vi.useRealTimers();
      await plane?.close();
      await db.delete(schema.agentBusMessages).where(eq(schema.agentBusMessages.conversationId, conversation));
      await db.delete(receipts).where(eq(receipts.principal, principal));
      await db.delete(schema.versions).where(inArray(schema.versions.name, settings));
      if (previous.length) await db.insert(schema.versions).values(previous);
      await pool.end();
    }
  }, 30_000,
);

it.skipIf(!config)('deletes the record of an expired external receipt after 180 days unless open work needs it', async () => {
  const pool = mysql.createPool({ ...config!, connectionLimit: 4 });
  const db = drizzle(pool, { schema, mode: 'default' });
  const env = { ...loadTestEnv(), DB_DATABASE: String(config!.database) }, keyring = testKeyring();
  const base = Date.UTC(2001, 0, 1), day = 86_400_000, principal = 'receipt-records:' + randomUUID(), effectId = randomUUID();
  const settings = [RETENTION_POLICY_KEY, RETENTION_RUN_KEY];
  const previous = await db.select().from(schema.versions).where(inArray(schema.versions.name, settings));
  const receipts = schema.controlPlaneCommandReceipts;
  const receipt = (ageDays: number, resultState: string, offset = 0) => ({
    principal, requestId: randomUUID(), kind: 'fixture.receipt', replayClass: 'external', ownerEpoch: randomUUID(),
    sequence: 0n, requestDigest: 'a'.repeat(64), resultState, resultEnc: resultState === 'available' ? encrypt('42', keyring) : null,
    createdAt: new Date(base - ageDays * day + offset).toISOString(),
  });
  const old = Array.from({ length: 150 }, (_, i) => receipt(181, 'expired', i));
  const held = receipt(181, 'expired', 5), unread = receipt(200, 'available');
  const soon = receipt(180, 'expired', 60_000), young = receipt(179, 'expired');
  const left = async () => (await db.select({ id: receipts.requestId, state: receipts.resultState }).from(receipts).where(eq(receipts.principal, principal)));
  let plane: Awaited<ReturnType<typeof createOwnedControlPlane>> | undefined;
  try {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(base);
    await db.delete(schema.versions).where(inArray(schema.versions.name, settings));
    await db.insert(schema.versions).values({ name: RETENTION_POLICY_KEY,
      version: JSON.stringify({ ...DEFAULT_SERVER_RETENTION, armed: true }), updatedAt: new Date().toISOString() });
    await db.insert(receipts).values([...old, held, unread, soon, young]);
    await db.insert(schema.controlPlaneOutbox).values({ id: effectId, principal, requestId: held.requestId, kind: 'fixture', target: 'fixture',
      status: 'pending', attempts: 0, availableAt: new Date(base + 400 * day).toISOString(), createdAt: new Date().toISOString(), payloadEnc: encrypt('{}', keyring) });
    plane = await createOwnedControlPlane({ pool, handle: db, env, keyring, error(err) { throw err; } });
    const index = plane.retention, runtime = plane.runtime;
    const due = () => index.obligations().find(item => item.key === 'history:receipts')!.dueAt;
    const drain = async () => {
      const sizes: number[] = [];
      for (let i = 0; i < 10 && due() <= Date.now() + 1_000; i++) {
        vi.setSystemTime(Math.max(Date.now(), due()));
        sizes.push(await runOwnerHistoryRetention(db, runtime, 'receipts', env, 'worker'));
      }
      return sizes;
    };
    const sizes = await drain();
    // One result expires first and its record leaves in the same pass, never more than 100 rows at once.
    expect(Math.max(...sizes)).toBeLessThanOrEqual(100);
    expect(sizes.reduce((a, b) => a + b, 0)).toBe(152);
    expect((await left()).map(row => row.id).sort()).toEqual([held, soon, young].map(row => row.requestId).sort());
    // The next record waits for its own age, in an hourly group.
    expect(due()).toBe(base + 3_600_000);
    vi.setSystemTime(due());
    expect(await runOwnerHistoryRetention(db, runtime, 'receipts', env, 'worker')).toBe(1);
    expect((await left()).map(row => row.id).sort()).toEqual([held, young].map(row => row.requestId).sort());
  } finally {
    vi.useRealTimers();
    await plane?.close();
    await db.delete(schema.controlPlaneOutbox).where(eq(schema.controlPlaneOutbox.id, effectId));
    await db.delete(receipts).where(eq(receipts.principal, principal));
    await db.delete(schema.versions).where(inArray(schema.versions.name, settings));
    if (previous.length) await db.insert(schema.versions).values(previous);
    await pool.end();
  }
}, 30_000);
