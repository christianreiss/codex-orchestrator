/**
 * Plans (card #2) D15: finished plans leave the database only when the
 * operator sets `plan_days` in Server history. Off by default; whole plans only;
 * an active plan never; the deletion is audited. On MySQL with the real owner.
 */
import { randomUUID } from 'node:crypto';
import mysql, { type RowDataPacket } from 'mysql2/promise';
import { drizzle } from 'drizzle-orm/mysql2';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as schema from '../../../src/db/schema.js';
import { createOwnedControlPlane } from '../../../src/control-plane/bootstrap.js';
import { mutateOwnerState } from '../../../src/control-plane/state/runtime.js';
import { stageUpdate } from '../../../src/control-plane/state/rows.js';
import { SettingsService } from '../../../src/services/settings.js';
import { PlansService } from '../../../src/services/plans.js';
import { PLANS_ENABLED_FLAG } from '../../../src/services/plans/contract.js';
import type { PlanCaller } from '../../../src/services/plans/owner.js';
import { purgeFinishedPlans } from '../../../src/ops/aged-records-worker.js';
import { retentionStatus, saveRetentionPolicy } from '../../../src/services/server-retention/admin.js';
import { RETENTION_POLICY_KEY } from '../../../src/services/server-retention/policy.js';
import { readDbConfig } from '../../helpers/test-db.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';

const config = readDbConfig();
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- results are read field by field
type Result = Record<string, any>;
const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();
const rid = () => `req-${randomUUID()}`;
const ADMIN = { userId: 4343 };
const TABLES = ['plan_steps', 'plan_handoffs', 'plan_complaints', 'plan_decisions', 'plan_ledger_entries', 'plan_checks', 'plan_journal', 'plan_revisions'];

describe.skipIf(!config)('retention of finished plans (MySQL)', { timeout: 120_000 }, () => {
  let pool: mysql.Pool;
  let db: never;
  let plane: Awaited<ReturnType<typeof createOwnedControlPlane>>;
  let plans: PlansService;
  const planIds: string[] = [];
  const keyring = testKeyring();
  const coordinator: PlanCaller = { principal: `agent:${randomUUID()}`, addressId: randomUUID(), sessionId: randomUUID(), bindingGeneration: 1, hostId: 1, engine: 'codex', revalidate() {} };
  const snapshot = () => plane.runtime.state.snapshot();
  const count = async (table: string, planId: string) =>
    Number((await pool.query<RowDataPacket[]>(`SELECT COUNT(*) AS n FROM ${table} WHERE ${table === 'plans' ? 'id' : 'plan_id'} = ?`, [planId]))[0][0]!.n);

  async function plan(): Promise<Result> {
    const result = (await plans.create({
      request_id: rid(),
      title: `Retention plan ${randomUUID().slice(0, 6)}`,
      slug: `ret-${randomUUID().slice(0, 8)}`,
      requester: { kind: 'admin', id: String(ADMIN.userId), display: 'Operator' },
      order: 'Verbatim operator order.',
      rules: { push: 'never', deploy: 'never' },
      start_state: { sha: 'b929aaf7a' },
      target: { statement: 'done' },
      steps: [{ key: 'P1', title: 'One', goal: 'first' }],
    }, { host: { id: 1 }, caller: coordinator })) as Result;
    planIds.push(result.plan_id);
    return result;
  }
  /** Finishes a plan through the console and dates its completion `days` ago. */
  async function finished(days: number, outcome: 'cancel' | 'failed' = 'cancel'): Promise<Result> {
    const made = await plan();
    if (outcome === 'cancel') await plans.adminCancel(made.slug, { request_id: rid(), reason: 'not needed' }, ADMIN);
    else await plans.adminForceClose(made.slug, { request_id: rid(), reason: 'gave up', confirm_slug: made.slug, outcome }, ADMIN);
    expect(snapshot().table('plans').get(made.plan_id)!.state).toBe('completed');
    await age(made.plan_id, days);
    return made;
  }
  async function age(planId: string, days: number) {
    const at = ago(days);
    await mutateOwnerState(plane.runtime, {
      kind: 'test.age', payload: { planId }, principal: 'system:test',
      prepare(ctx) {
        stageUpdate(ctx, 'plans', planId, { completedAt: at, updatedAt: at });
        return null;
      },
    });
  }
  const drain = async () => { let total = 0; for (let n = await purgeFinishedPlans(plane.runtime); n; n = await purgeFinishedPlans(plane.runtime)) total += n; return total; };
  const setDays = async (planDays: number | null) => {
    const status = retentionStatus(db);
    await saveRetentionPolicy(db, { policy: { ...status.policy, plan_days: planDays }, expected_revision: status.revision });
  };
  const audits = async (planId: string) =>
    (await pool.query<RowDataPacket[]>('SELECT payload FROM admin_events WHERE type = ?', ['plan.retention_deleted']))[0]
      .filter((row) => String(typeof row.payload === 'string' ? row.payload : JSON.stringify(row.payload)).includes(planId));

  beforeAll(async () => {
    pool = mysql.createPool({ ...config!, connectionLimit: 4 });
    db = drizzle(pool, { schema, mode: 'default' }) as never;
    const env = { ...loadTestEnv(), DB_DATABASE: String(config!.database) };
    plane = await createOwnedControlPlane({ pool, handle: db as never, env, keyring, error(err) { throw err; } });
    plans = new PlansService({ db: db as never, keyring, publicBaseUrl: 'https://orchestrator.test' });
    await new SettingsService(db as never).setFlag(PLANS_ENABLED_FLAG, true);
  });

  afterAll(async () => {
    await plane?.close();
    for (const table of ['plans', ...TABLES]) await pool.query(`DELETE FROM ${table} WHERE ${table === 'plans' ? 'id' : 'plan_id'} IN (?)`, [planIds.length ? planIds : ['-']]);
    await pool.query('DELETE FROM control_plane_command_receipts WHERE principal IN (?)', [[`admin:${ADMIN.userId}`, coordinator.principal, 'system:test']]);
    await pool.query("DELETE FROM admin_events WHERE type = 'plan.retention_deleted'");
    await pool.query('DELETE FROM versions WHERE name IN (?, ?)', [PLANS_ENABLED_FLAG, RETENTION_POLICY_KEY]);
    await pool.end();
  });

  it('is off by default: nothing leaves, however old the plan is', async () => {
    const status = retentionStatus(db);
    expect(status.policy.plan_days).toBeNull();
    expect(status.limits.plan_days).toEqual([1, 3650]);
    const old = await finished(2000);
    expect(await purgeFinishedPlans(plane.runtime)).toBe(0);
    expect(snapshot().table('plans').get(old.plan_id)).toBeTruthy();
    expect(await count('plans', old.plan_id)).toBe(1);
    expect(await audits(old.plan_id)).toHaveLength(0);
  });

  it('removes only finished plans past the age, whole, and never an active one', async () => {
    const oldCanceled = await finished(40);
    const oldFailed = await finished(31, 'failed');
    const young = await finished(5);
    const active = await plan();
    // Age alone never makes an active plan eligible.
    await mutateOwnerState(plane.runtime, { kind: 'test.stale', payload: {}, principal: 'system:test', prepare(ctx) { stageUpdate(ctx, 'plans', active.plan_id, { updatedAt: ago(400), createdAt: ago(400) }); return null; } });
    const closing = await plan();
    // Closing (cancel with an open ledger entry) is not finished either.
    await plans.ledger({ request_id: rid(), plan: closing.slug, action: 'add', kind: 'dir', locator: '/tmp/agents/x', purpose: 'scratch', coordinator_token: closing.coordinator_token }, { host: { id: 1 }, caller: coordinator });
    await plans.adminCancel(closing.slug, { request_id: rid(), reason: 'stop' }, ADMIN);
    expect(snapshot().table('plans').get(closing.plan_id)!.state).toBe('closing');

    // Before the purge the plans to go have a journal and a final snapshot to lose.
    for (const table of ['plan_journal', 'plan_revisions']) expect(await count(table, oldCanceled.plan_id)).toBeGreaterThan(0);
    await setDays(30);
    expect(retentionStatus(db).policy.plan_days).toBe(30);
    // The two above, plus the 2000-day plan the first test left behind.
    expect(await drain()).toBe(3);

    for (const gone of [oldCanceled, oldFailed]) {
      expect(snapshot().table('plans').get(gone.plan_id)).toBeUndefined();
      for (const table of ['plans', ...TABLES]) expect(await count(table, gone.plan_id), `${table} of a removed plan`).toBe(0);
    }
    for (const kept of [young, active, closing]) {
      expect(snapshot().table('plans').get(kept.plan_id)).toBeTruthy();
      expect(await count('plans', kept.plan_id)).toBe(1);
      expect(await count('plan_journal', kept.plan_id)).toBeGreaterThan(0);
    }
    expect(await count('plan_revisions', young.plan_id)).toBeGreaterThan(0);
    for (const open of [active, closing]) expect(await count('plan_steps', open.plan_id)).toBeGreaterThan(0);
    expect(snapshot().table('planSteps').by('planId', active.plan_id)).toHaveLength(1);
    // A second pass finds nothing more.
    expect(await purgeFinishedPlans(plane.runtime)).toBe(0);
  });

  it('writes an audit row naming what it deleted, in the same commit', async () => {
    await setDays(10);
    const old = await finished(20);
    expect(await drain()).toBeGreaterThanOrEqual(1);
    const rows = await audits(old.plan_id);
    expect(rows).toHaveLength(1);
    const payload = typeof rows[0]!.payload === 'string' ? JSON.parse(rows[0]!.payload) : rows[0]!.payload;
    expect(payload).toMatchObject({ plan_days: 10, plans: expect.arrayContaining([expect.objectContaining({ id: old.plan_id, slug: old.slug, outcome: 'canceled' })]) });
  });

  it('is off again when the operator sets it back to off', async () => {
    await setDays(null);
    const old = await finished(900);
    expect(await purgeFinishedPlans(plane.runtime)).toBe(0);
    expect(await count('plans', old.plan_id)).toBe(1);
  });
});
