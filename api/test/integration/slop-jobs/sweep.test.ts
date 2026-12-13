import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { coordProjects, slopJobs, slopRuns } from '../../../src/db/schema.js';
import type { RouteContext } from '../../../src/routes/index.js';
import { SlopJobsService } from '../../../src/services/slop-jobs.js';
import {
  createIsolatedTestDb,
  isolatedDbSetupTimeoutMs,
  isolatedDbTeardownTimeoutMs,
  readDbConfig,
} from '../../helpers/test-db.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';
import { sqlOwner } from '../../helpers/test-owner.js';
import { TrafficCensus } from '../../../src/observability/traffic-census.js';

describe.skipIf(!readDbConfig())('Slop worker recovery on MySQL', () => {
  let handle: Awaited<ReturnType<typeof createIsolatedTestDb>>;
  beforeAll(async () => {
    handle = await createIsolatedTestDb('slop');
  }, isolatedDbSetupTimeoutMs);
  afterAll(async () => { await handle?.close(); }, isolatedDbTeardownTimeoutMs);

  it('retains an active expired job and removes expired idle and orphaned jobs', async () => {
    const db = handle.db;
    const root = await mkdtemp(join(tmpdir(), 'slop-sweep-'));
    const now = new Date().toISOString();
    const expired = new Date(Date.now() - 25 * 3600_000).toISOString();
    const [project] = await db.insert(coordProjects).values({ slug: `sweep-${randomUUID()}`, createdAt: now, updatedAt: now });
    const projectId = Number(project.insertId);
    const owner = await sqlOwner(db);
    const service = new SlopJobsService({ db: owner.db, env: { ...loadTestEnv(), DATA_ROOT: root }, keyring: testKeyring() } as RouteContext);
    const active = randomUUID(), idle = randomUUID(), orphan = randomUUID(), run = randomUUID();
    const ids = [active, idle, orphan];
    try {
      const values = { projectId, title: 'cleanup fixture', createdBy: 'fixture', createdAt: expired, updatedAt: now };
      await db.insert(slopJobs).values([
        { ...values, id: active, lastActivityAt: expired },
        { ...values, id: idle, lastActivityAt: expired },
        { ...values, id: orphan, projectId: 0, lastActivityAt: now },
      ]);
      await db.insert(slopRuns).values({
        id: run, jobId: active, seq: 1, clientKey: run, mode: 'quick', status: 'scanning', snapshotJson: '{}',
        createdBy: 'fixture', createdAt: now, updatedAt: now,
      });
      expect(await service.purge(active, now)).toBe(false);
      expect(await service.purge(idle, expired)).toBe(false);
      const next = await service.sweep();
      expect(next).toBeGreaterThan(Date.now());
      const retained = await db.select({ id: slopJobs.id }).from(slopJobs).where(inArray(slopJobs.id, ids));
      expect(retained).toEqual([{ id: active }]);
      await db.update(slopRuns).set({ status: 'completed' }).where(eq(slopRuns.id, run));
      await service.sweep();
      expect(await db.select().from(slopJobs).where(eq(slopJobs.id, active))).toEqual([]);
    } finally {
      owner.close();
      await db.delete(slopRuns).where(eq(slopRuns.id, run));
      await db.delete(slopJobs).where(inArray(slopJobs.id, ids));
      await db.delete(coordProjects).where(eq(coordProjects.id, projectId));
      await rm(root, { recursive: true, force: true });
    }
  });

  it('polls an open run every tick but repeats the job housekeeping only when due', async () => {
    // Production read slop_jobs about every 23 s all day: each 15 s poll of an
    // open run also re-ran the idle and orphan queries over every job.
    const db = handle.db;
    const root = await mkdtemp(join(tmpdir(), 'slop-sweep-'));
    const now = new Date().toISOString();
    const [project] = await db.insert(coordProjects).values({ slug: `sweep-${randomUUID()}`, createdAt: now, updatedAt: now });
    const projectId = Number(project.insertId);
    const owner = await sqlOwner(db);
    const service = new SlopJobsService({ db: owner.db, env: { ...loadTestEnv(), DATA_ROOT: root }, keyring: testKeyring() } as RouteContext);
    const job = randomUUID(), run = randomUUID();
    const census = new TrafficCensus();
    census.attachDatabase();
    try {
      await db.insert(slopJobs).values({
        id: job, projectId, title: 'poll fixture', createdBy: 'fixture', createdAt: now, updatedAt: now, lastActivityAt: now,
      });
      await db.insert(slopRuns).values({
        id: run, jobId: job, seq: 1, clientKey: run, mode: 'quick', status: 'scanning', snapshotJson: '{}',
        createdBy: 'fixture', createdAt: now, updatedAt: now,
      });
      const jobReads = () => census.snapshot().db.statements
        .filter((entry) => entry.key.startsWith('timer slop | SELECT slop_jobs')).reduce((sum, entry) => sum + entry.count, 0);
      for (let tick = 0; tick < 3; tick++) expect(await census.run('timer', 'timer slop', () => service.sweep())).toBeGreaterThan(Date.now());
      const runReads = census.snapshot().db.statements.find((entry) => entry.key === 'timer slop | SELECT slop_runs')?.count ?? 0;
      expect(runReads).toBeGreaterThanOrEqual(3);
      expect(jobReads()).toBe(2); // the first tick's idle and orphan queries only
      // Once nothing is open, the sweep does its housekeeping again.
      await db.update(slopRuns).set({ status: 'completed' }).where(eq(slopRuns.id, run));
      await census.run('timer', 'timer slop', () => service.sweep());
      expect(jobReads()).toBeGreaterThan(2);
    } finally {
      census.detachDatabase();
      owner.close();
      await db.delete(slopRuns).where(eq(slopRuns.id, run));
      await db.delete(slopJobs).where(eq(slopJobs.id, job));
      await db.delete(coordProjects).where(eq(coordProjects.id, projectId));
      await rm(root, { recursive: true, force: true });
    }
  });

  it('continues a full housekeeping batch on the next tick while a run is open', async () => {
    // A full batch of 200 asks for an immediate rerun; the 10-minute housekeeping
    // deferral for open runs must not swallow that rerun.
    const db = handle.db;
    const root = await mkdtemp(join(tmpdir(), 'slop-sweep-'));
    const now = new Date().toISOString();
    const expired = new Date(Date.now() - 25 * 3600_000).toISOString();
    const [project] = await db.insert(coordProjects).values({ slug: `sweep-${randomUUID()}`, createdAt: now, updatedAt: now });
    const projectId = Number(project.insertId);
    const owner = await sqlOwner(db);
    const service = new SlopJobsService({ db: owner.db, env: { ...loadTestEnv(), DATA_ROOT: root }, keyring: testKeyring() } as RouteContext);
    const busy = randomUUID(), run = randomUUID();
    const idle = Array.from({ length: 205 }, () => randomUUID());
    try {
      const values = { projectId, title: 'batch fixture', createdBy: 'fixture', createdAt: expired, updatedAt: expired };
      await db.insert(slopJobs).values([{ ...values, id: busy, lastActivityAt: now }, ...idle.map((id) => ({ ...values, id, lastActivityAt: expired }))]);
      await db.insert(slopRuns).values({
        id: run, jobId: busy, seq: 1, clientKey: run, mode: 'quick', status: 'scanning', snapshotJson: '{}',
        createdBy: 'fixture', createdAt: now, updatedAt: now,
      });
      expect(await service.sweep()).toBeLessThanOrEqual(Date.now());
      await service.sweep();
      expect(await db.select({ id: slopJobs.id }).from(slopJobs).where(inArray(slopJobs.id, idle))).toEqual([]);
    } finally {
      owner.close();
      await db.delete(slopRuns).where(eq(slopRuns.id, run));
      await db.delete(slopJobs).where(inArray(slopJobs.id, [busy, ...idle]));
      await db.delete(coordProjects).where(eq(coordProjects.id, projectId));
      await rm(root, { recursive: true, force: true });
    }
  });
});
