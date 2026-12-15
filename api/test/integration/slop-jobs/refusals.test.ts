/**
 * Slop jobs: the refusals and state transitions an agent can reach through the
 * slop_job_* tools, on a real MySQL schema so "nothing was written" is checked
 * against real transactions.
 *
 * The slop worker container is not started. A run's worker result is a JSON
 * file in its run directory; the tests write that file themselves, exactly as
 * the worker would, and let the service advance the run.
 */
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { coordProjects, slopJobFiles, slopJobs, slopRuns, type Host } from '../../../src/db/schema.js';
import type { RouteContext } from '../../../src/routes/index.js';
import { encrypt } from '../../../src/security/secret-box.js';
import { AdvisorService } from '../../../src/services/advisor.js';
import { AgentTransfersService } from '../../../src/services/agent-transfers.js';
import { SlopJobsService } from '../../../src/services/slop-jobs.js';
import { SLOP_LIMITS } from '../../../src/services/slop-jobs/paths.js';
import { REVIEW_FENCE } from '../../../src/services/slop-jobs/review.js';
import {
  createIsolatedTestDb,
  isolatedDbSetupTimeoutMs,
  isolatedDbTeardownTimeoutMs,
  readDbConfig,
} from '../../helpers/test-db.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';
import { sqlOwner, type SqlOwner } from '../../helpers/test-owner.js';

const host = { id: 1 } as Host;

/** Resolves to the thrown API error so status and code can be checked together. */
async function refusal(promise: Promise<unknown>): Promise<{ status: number; code: string; message: string }> {
  try {
    await promise;
  } catch (error) {
    const e = error as { status?: number; code?: string; message?: string };
    return { status: e.status ?? 0, code: e.code ?? '', message: e.message ?? '' };
  }
  throw new Error('expected the call to be refused');
}

const exists = async (path: string) => stat(path).then(() => true, () => false);

/** The stored digest of an upload; a removal has none. */
function digestOf(result: Awaited<ReturnType<SlopJobsService['put']>>): string {
  if (!('sha256' in result) || typeof result.sha256 !== 'string') throw new Error('expected an uploaded file');
  return result.sha256;
}

describe.skipIf(!readDbConfig())('slop job refusals and run states on MySQL', () => {
  let handle: Awaited<ReturnType<typeof createIsolatedTestDb>>;
  let owner: SqlOwner;
  let service: SlopJobsService;
  let root: string;
  const projects = { a: '', b: '' };
  const keyring = testKeyring();

  beforeAll(async () => {
    handle = await createIsolatedTestDb('slop');
    root = await mkdtemp(join(tmpdir(), 'slop-refusals-'));
    const at = new Date().toISOString();
    projects.a = `slop-a-${randomUUID().slice(0, 8)}`;
    projects.b = `slop-b-${randomUUID().slice(0, 8)}`;
    await handle.db.insert(coordProjects).values([
      { slug: projects.a, createdAt: at, updatedAt: at },
      { slug: projects.b, createdAt: at, updatedAt: at },
    ]);
    // Projects are owner state: they must exist before the owner hydrates.
    owner = await sqlOwner(handle.db);
    service = new SlopJobsService({ db: owner.db, env: { ...loadTestEnv(), DATA_ROOT: root }, keyring } as RouteContext);
  }, isolatedDbSetupTimeoutMs);

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    owner?.close();
    if (root) await rm(root, { recursive: true, force: true });
    await handle?.close();
  }, isolatedDbTeardownTimeoutMs);

  const newJob = async (project = projects.a) =>
    (await service.create({ project, title: 'Review fixture' }, host)).job.job_id;
  const jobRow = async (id: string) => (await handle.db.select().from(slopJobs).where(eq(slopJobs.id, id)))[0];
  const fileRows = async (id: string) => handle.db.select().from(slopJobFiles).where(eq(slopJobFiles.jobId, id));
  const runRows = async (id: string) => handle.db.select().from(slopRuns).where(eq(slopRuns.jobId, id));
  const blobPath = (digest: string) => join(root, 'slop', 'blobs', digest.slice(0, 2), digest);
  const workerResult = async (runId: string, task: 'scan' | 'report', body: unknown) => {
    await mkdir(service.runDir(runId), { recursive: true });
    await writeFile(join(service.runDir(runId), `${task}.result.json`), typeof body === 'string' ? body : JSON.stringify(body));
  };
  const report = (findings: Array<Record<string, unknown>> = []) => ({ version: 2, findings, errors: [], coverage: ['Source scan: 1 files.'] });
  const insertRun = async (jobId: string, values: Partial<typeof slopRuns.$inferInsert>) => {
    const id = randomUUID(), at = new Date().toISOString();
    await handle.db.insert(slopRuns).values({
      id, jobId, seq: 1, clientKey: `${jobId}:${id}`, mode: 'full', status: 'reviewing', snapshotJson: '{}',
      createdBy: 'fixture', createdAt: at, updatedAt: at, ...values,
    });
    return id;
  };

  describe('module switch and lookups', () => {
    it('refuses every tool while an operator has switched the module off', async () => {
      await service.setEnabled(false);
      try {
        expect(await refusal(service.assertEnabled())).toMatchObject({ status: 403, code: 'slop_jobs_disabled' });
        expect((await service.adminState()).enabled).toBe(false);
      } finally {
        await service.setEnabled(true);
      }
      await expect(service.assertEnabled()).resolves.toBeUndefined();
    });

    it('refuses malformed and unknown project slugs without creating a job', async () => {
      expect(await refusal(service.create({ title: 't' }, host))).toMatchObject({ status: 422, code: 'validation_failed' });
      expect(await refusal(service.create({ project: '../other', title: 't' }, host))).toMatchObject({ status: 422 });
      expect(await refusal(service.create({ project: 'no-such-project', title: 't' }, host))).toMatchObject({
        status: 404,
        code: 'project_not_found',
      });
      expect(await refusal(service.create({ project: projects.a }, host))).toMatchObject({ status: 422 });
      expect((await service.list({ project: projects.a })).jobs.filter((j) => j.title === 't')).toEqual([]);
    });

    it('refuses a description over the limit on create and on describe, leaving the stored one alone', async () => {
      const big = 'x'.repeat(SLOP_LIMITS.maxDescriptionBytes + 1);
      const before = (await handle.db.select().from(slopJobs)).length;
      expect(await refusal(service.create({ project: projects.a, title: 'big', description: big }, host))).toMatchObject({ status: 422 });
      expect((await handle.db.select().from(slopJobs)).length).toBe(before);

      const id = (await service.create({ project: projects.a, title: 'desc', description: 'first' }, host)).job.job_id;
      expect(await refusal(service.describe({ job_id: id, description: big }, host))).toMatchObject({ status: 422 });
      expect(await jobRow(id)).toMatchObject({ description: 'first', descriptionRev: 1 });
      // Re-sending the same text is not a new revision.
      expect((await service.describe({ job_id: id, description: 'first' }, host)).changed).toBe(false);
      expect((await jobRow(id))!.descriptionRev).toBe(1);
      const cleared = await service.describe({ job_id: id, description: '' }, host);
      expect(cleared).toMatchObject({ changed: true, job: { description_rev: 2, has_description: false } });
    });

    it('refuses a malformed job id and an unknown or closed job', async () => {
      expect(await refusal(service.get({ job_id: 'not-a-uuid' }))).toMatchObject({ status: 422, code: 'validation_failed' });
      expect(await refusal(service.get({ job_id: randomUUID() }))).toMatchObject({ status: 404, code: 'slop_job_not_found' });
      const id = await newJob();
      await handle.db.update(slopJobs).set({ status: 'closed' }).where(eq(slopJobs.id, id));
      for (const call of [
        () => service.get({ job_id: id }),
        () => service.put({ job_id: id, path: 'a.ts', content: 'x' }, host),
        () => service.describe({ job_id: id, description: 'd' }, host),
        () => service.run({ job_id: id, mode: 'quick', client_message_id: randomUUID(), wait_seconds: 0 }, host),
        () => service.close({ job_id: id }),
      ])
        expect(await refusal(call())).toMatchObject({ status: 404, code: 'slop_job_not_found' });
      expect(await fileRows(id)).toEqual([]);
      expect(await runRows(id)).toEqual([]);
    });

    it('purges a job whose project is gone instead of serving it', async () => {
      const id = randomUUID(), at = new Date().toISOString();
      await handle.db.insert(slopJobs).values({
        id, projectId: 987_654, title: 'orphan', status: 'open', createdBy: 'fixture', createdAt: at, updatedAt: at, lastActivityAt: at,
      });
      expect(await refusal(service.get({ job_id: id }))).toMatchObject({ status: 404, code: 'slop_job_not_found' });
      expect(await jobRow(id)).toBeUndefined();
    });

    it('keeps the admin view of a job inside its own project', async () => {
      const id = await newJob(projects.a);
      expect((await service.adminGet(projects.a, id)).job.job_id).toBe(id);
      expect(await refusal(service.adminGet(projects.b, id))).toMatchObject({ status: 404, code: 'slop_job_not_found' });
      expect(await refusal(service.adminGet(projects.a, 'not-a-uuid'))).toMatchObject({ status: 404 });
      expect((await service.adminList(projects.b)).jobs.map((j) => j.job_id)).not.toContain(id);
    });
  });

  describe('uploads', () => {
    it('requires exactly one of transfer_id or content', async () => {
      const id = await newJob();
      expect(await refusal(service.put({ job_id: id, path: 'a.ts' }, host))).toMatchObject({ status: 422 });
      expect(await refusal(service.put({ job_id: id, path: 'a.ts', content: 'x', transfer_id: 'tid' }, host))).toMatchObject({
        status: 422,
      });
      expect(await fileRows(id)).toEqual([]);
    });

    it('refuses traversal, reserved and non-text uploads before storing anything', async () => {
      const id = await newJob();
      for (const path of ['../escape.ts', '/etc/passwd', '.git/config'])
        expect(await refusal(service.put({ job_id: id, path, content: 'x' }, host))).toMatchObject({ status: 422 });
      expect(await refusal(service.put({ job_id: id, path: 'a.ts', content: 'nul\u0000byte' }, host))).toMatchObject({
        status: 422,
      });
      expect(await refusal(service.put({ job_id: id, path: 'a11y.json', kind: 'a11y', content: '{not json' }, host))).toMatchObject({
        status: 422,
      });
      expect(await fileRows(id)).toEqual([]);
    });

    it('enforces the inline and file size limits, also when a transfer delivers more than it announced', async () => {
      const id = await newJob();
      const inline = 'a'.repeat(SLOP_LIMITS.maxInlineBytes + 1);
      expect(await refusal(service.put({ job_id: id, path: 'big.ts', content: inline }, host))).toMatchObject({ status: 422 });

      const info = vi.spyOn(AgentTransfersService.prototype, 'info').mockResolvedValue({ size_bytes: SLOP_LIMITS.maxFileBytes + 1 } as never);
      const get = vi.spyOn(AgentTransfersService.prototype, 'get');
      expect(await refusal(service.put({ job_id: id, path: 'big.ts', transfer_id: 'tid' }, host))).toMatchObject({ status: 422 });
      expect(get).not.toHaveBeenCalled();

      // The announced size is small, the bytes are not: the stored size is what counts.
      info.mockResolvedValue({ size_bytes: 10 } as never);
      const oversized = Buffer.alloc(SLOP_LIMITS.maxFileBytes + 1, 0x61);
      get.mockResolvedValue({ content_b64: oversized.toString('base64'), next_offset: null } as never);
      expect(await refusal(service.put({ job_id: id, path: 'big.ts', transfer_id: 'tid' }, host))).toMatchObject({ status: 422 });
      expect(await fileRows(id)).toEqual([]);
    });

    it('reassembles a chunked transfer and stores it as one revision', async () => {
      const id = await newJob();
      vi.spyOn(AgentTransfersService.prototype, 'info').mockResolvedValue({ size_bytes: 8 } as never);
      vi.spyOn(AgentTransfersService.prototype, 'get').mockImplementation(async (_id, options) =>
        (options?.offset === 0
          ? { content_b64: Buffer.from('half').toString('base64'), next_offset: 4 }
          : { content_b64: Buffer.from('done').toString('base64'), next_offset: null }) as never,
      );
      const put = await service.put({ job_id: id, path: 'src/a.ts', transfer_id: 'tid' }, host);
      expect(put).toMatchObject({ rev: 1, size_bytes: 8, kind: 'source' });
      expect(await readFile(blobPath(digestOf(put)), 'utf8')).toBe('halfdone');
    });

    it('treats an identical re-upload as unchanged and refuses to remove a missing file', async () => {
      const id = await newJob();
      const first = await service.put({ job_id: id, path: 'src/a.ts', content: 'one' }, host);
      const again = await service.put({ job_id: id, path: 'src/a.ts', content: 'one' }, host);
      expect(again).toMatchObject({ rev: first.rev, unchanged: true });
      expect(await fileRows(id)).toHaveLength(1);
      expect(await refusal(service.put({ job_id: id, path: 'src/missing.ts', remove: true }, host))).toMatchObject({
        status: 404,
        code: 'slop_file_not_found',
      });
      // A file and a directory of the same name cannot both exist.
      expect(await refusal(service.put({ job_id: id, path: 'src/a.ts/b.ts', content: 'x' }, host))).toMatchObject({
        status: 409,
        code: 'slop_path_collision',
      });
      expect(await fileRows(id)).toHaveLength(1);
    });

    it('refuses uploads to an idle-expired job the sweeper has not removed yet', async () => {
      const id = await newJob();
      await handle.db.update(slopJobs).set({ lastActivityAt: '2000-01-01T00:00:00.000Z' }).where(eq(slopJobs.id, id));
      expect(await refusal(service.put({ job_id: id, path: 'a.ts', content: 'x' }, host))).toMatchObject({
        status: 404,
        code: 'slop_job_not_found',
      });
      expect(await fileRows(id)).toEqual([]);
    });
  });

  describe('runs', () => {
    it('validates mode and client_message_id before anything is written', async () => {
      const id = await newJob();
      await service.put({ job_id: id, path: 'src/a.ts', content: 'x' }, host);
      expect(await refusal(service.run({ job_id: id, mode: 'deep', client_message_id: randomUUID() }, host))).toMatchObject({
        status: 422,
        code: 'validation_failed',
      });
      expect(await refusal(service.run({ job_id: id, mode: 'quick', client_message_id: 'retry-1' }, host))).toMatchObject({
        status: 422,
      });
      expect(
        await refusal(service.run({ job_id: id, mode: 'quick', client_message_id: randomUUID(), wait_seconds: -1 }, host)),
      ).toMatchObject({ status: 422, message: 'wait_seconds must be 0-25' });
      expect(await runRows(id)).toEqual([]);
      expect((await jobRow(id))!.runCount).toBe(0);
    });

    it('refuses a full run without a managed agent identity and records no run', async () => {
      const id = await newJob();
      await service.put({ job_id: id, path: 'src/a.ts', content: 'x' }, host);
      expect(await refusal(service.run({ job_id: id, mode: 'full', client_message_id: randomUUID(), wait_seconds: 0 }, host))).toMatchObject({
        status: 403,
        code: 'slop_agent_identity_required',
      });
      expect(await runRows(id)).toEqual([]);
      expect((await jobRow(id))!.runCount).toBe(0);
    });

    it('refuses to scan a job with no current source file and rolls the run counter back', async () => {
      const id = await newJob();
      await service.put({ job_id: id, path: 'src/a.ts', content: 'x' }, host);
      await service.put({ job_id: id, path: 'src/a.ts', remove: true }, host);
      // A screenshot is not scanned by a quick run.
      await service.put({ job_id: id, path: 'shots/home.png', content: 'png-ish text' }, host);
      expect(await refusal(service.run({ job_id: id, mode: 'quick', client_message_id: randomUUID(), wait_seconds: 0 }, host))).toMatchObject({
        status: 409,
        code: 'slop_job_empty',
      });
      expect(await runRows(id)).toEqual([]);
      expect((await jobRow(id))!.runCount).toBe(0);
    });

    it('replays a retried run with the same client_message_id instead of starting a second one', async () => {
      const id = await newJob();
      await service.put({ job_id: id, path: 'src/a.ts', content: 'export const a = 1;\n' }, host);
      const clientMessageId = randomUUID();
      const first = await service.run({ job_id: id, mode: 'quick', client_message_id: clientMessageId, wait_seconds: 0 }, host);
      expect(first.run).toMatchObject({ status: 'scanning', seq: 1 });
      expect(first.next).toMatch(/slop_job_result/);
      const dir = service.runDir(first.run.run_id);
      expect(await readFile(join(dir, 'tree', 'src', 'a.ts'), 'utf8')).toBe('export const a = 1;\n');
      expect(JSON.parse(await readFile(join(dir, 'scan.request.json'), 'utf8'))).toEqual({ task: 'scan', full: false, artifacts: {} });

      const retry = await service.run({ job_id: id, mode: 'quick', client_message_id: clientMessageId.toUpperCase(), wait_seconds: 0 }, host);
      expect(retry.run.run_id).toBe(first.run.run_id);
      // The same id for another mode is a different request, not a retry.
      expect(
        await refusal(service.run({ job_id: id, mode: 'full', client_message_id: clientMessageId, wait_seconds: 0 }, host)),
      ).toMatchObject({ status: 409, code: 'slop_run_idempotency_conflict' });
      expect(await runRows(id)).toHaveLength(1);
      expect((await jobRow(id))!.runCount).toBe(1);
    });

    it('completes a quick run from the worker result and removes its run directory', async () => {
      const id = await newJob();
      await service.put({ job_id: id, path: 'src/a.ts', content: 'x' }, host);
      const { run } = await service.run({ job_id: id, mode: 'quick', client_message_id: randomUUID(), wait_seconds: 0 }, host);
      // No worker answer yet: still scanning, nothing recorded.
      await service.advance(run.run_id);
      expect((await runRows(id))[0]!.status).toBe('scanning');
      const finding = { id: 'f1', priority: 'P1', kind: 'measured', rule: 'contrast', location: 'src/a.ts:1', message: 'low contrast' };
      const suppressed = { ...finding, id: 'f2', priority: 'P0', suppression: 'brand colour' };
      await workerResult(run.run_id, 'scan', { state: 'done', exit_code: 0, slop_version: '9.9', report: report([finding, suppressed]) });
      const result = await service.result({ job_id: id, wait_seconds: 0 });
      expect(result.run).toMatchObject({ status: 'completed', slop_version: '9.9', counts: { P0: 0, P1: 1, suppressed: 1 } });
      expect(await exists(service.runDir(run.run_id))).toBe(false);
      const markdown = await service.result({ job_id: id, run: '1', format: 'markdown', wait_seconds: 0 });
      const text = 'markdown' in markdown ? markdown.markdown : '';
      expect(text).toContain('## P1 (1)');
      expect(text).toContain('## Suppressed (1)');
    });

    it('marks a scan with unsupported files incomplete and a failed scan failed with only the stderr tail', async () => {
      const id = await newJob();
      await service.put({ job_id: id, path: 'src/a.ts', content: 'x' }, host);
      const incomplete = await service.run({ job_id: id, mode: 'quick', client_message_id: randomUUID(), wait_seconds: 0 }, host);
      await workerResult(incomplete.run.run_id, 'scan', { state: 'done', exit_code: 3, report: report() });
      await service.advance(incomplete.run.run_id);

      const failed = await service.run({ job_id: id, mode: 'quick', client_message_id: randomUUID(), wait_seconds: 0 }, host);
      await workerResult(failed.run.run_id, 'scan', { state: 'failed', exit_code: 2, stderr: `${'early noise '.repeat(100)}panic: boom` });
      await service.advance(failed.run.run_id);

      const rows = await runRows(id);
      expect(rows.find((r) => r.id === incomplete.run.run_id)).toMatchObject({ status: 'incomplete', exitCode: 3 });
      const failedRow = rows.find((r) => r.id === failed.run.run_id)!;
      expect(failedRow).toMatchObject({ status: 'failed', exitCode: 2, reportJson: null });
      expect(failedRow.error).toMatch(/^slop scan failed \(exit 2\): .*panic: boom$/);
      expect(failedRow.error!.length).toBeLessThan(560);
    });

    it('keeps waiting on a half-written worker result instead of failing the run', async () => {
      const id = await newJob();
      await service.put({ job_id: id, path: 'src/a.ts', content: 'x' }, host);
      const { run } = await service.run({ job_id: id, mode: 'quick', client_message_id: randomUUID(), wait_seconds: 0 }, host);
      await workerResult(run.run_id, 'scan', '{"state":"do');
      await service.advance(run.run_id);
      expect((await runRows(id))[0]).toMatchObject({ status: 'scanning', exitCode: null });
    });

    it('fails runs that outlived their deadline, and full runs that lost their request', async () => {
      const id = await newJob();
      const old = new Date(Date.now() - (SLOP_LIMITS.runTimeoutMinutes + 1) * 60_000).toISOString();
      const stuck = await insertRun(id, { mode: 'quick', status: 'scanning', createdAt: old });
      const lost = await insertRun(id, { seq: 2, mode: 'full', status: 'scanning', createdAt: new Date(Date.now() - 6 * 60_000).toISOString() });
      const fresh = await insertRun(id, { seq: 3, mode: 'full', status: 'scanning' });
      for (const run of [stuck, lost, fresh]) await service.advance(run);
      const rows = await runRows(id);
      expect(rows.find((r) => r.id === stuck)).toMatchObject({ status: 'failed' });
      expect(rows.find((r) => r.id === stuck)!.error).toContain(`within ${SLOP_LIMITS.runTimeoutMinutes} minutes`);
      expect(rows.find((r) => r.id === lost)).toMatchObject({ status: 'failed' });
      expect(rows.find((r) => r.id === lost)!.error).toContain('interrupted');
      expect(rows.find((r) => r.id === fresh)).toMatchObject({ status: 'scanning' });
    });

    it('refuses result lookups for a job without runs and for an unknown run', async () => {
      const id = await newJob();
      expect(await refusal(service.result({ job_id: id }))).toMatchObject({ status: 404, code: 'slop_run_not_found' });
      await insertRun(id, { status: 'completed' });
      expect(await refusal(service.result({ job_id: id, run: '7' }))).toMatchObject({ status: 404, code: 'slop_run_not_found' });
      expect(await refusal(service.result({ job_id: id, wait_seconds: 'soon' }))).toMatchObject({ status: 422 });
    });
  });

  describe('advisor review states', () => {
    const scanJson = JSON.stringify(report());
    const reviewed = (block: string | null, verdict = '{"verdict":"disagree","summary":"two primaries","evidence":[]}') =>
      encrypt(`Findings.\n\n${block === null ? '' : `\`\`\`${REVIEW_FENCE}\n${block}\n\`\`\`\n\n`}\`\`\`json\n${verdict}\n\`\`\``, keyring);
    const finding = {
      rule: 'hierarchy', location: 'src/a.ts:1', evidence: 'two primary buttons', message: 'competing actions',
      remedy: 'demote one', acceptance: 'one primary', alternative: 'both may matter',
    };

    it('fails a review whose advisor turn did not complete and keeps the verdict it could read', async () => {
      const id = await newJob();
      const run = await insertRun(id, { scanJson, advisorReplyEnc: reviewed(null), advisorReplyStatus: 'failed' });
      await service.advance(run);
      const [row] = await runRows(id);
      expect(row).toMatchObject({ status: 'failed', verdictJson: null });
      expect(row!.error).toContain('status failed');
    });

    it('records only the quick report when the advisor answered without a review block', async () => {
      const id = await newJob();
      const run = await insertRun(id, { scanJson, advisorReplyEnc: reviewed(null), advisorReplyStatus: 'completed' });
      await service.advance(run);
      const [row] = await runRows(id);
      expect(row).toMatchObject({ status: 'incomplete', reportJson: scanJson });
      expect(JSON.parse(row!.verdictJson!)).toMatchObject({ verdict: 'disagree' });
    });

    it('hands a review block to the worker for validation and finishes from its report', async () => {
      const id = await newJob();
      const run = await insertRun(id, {
        scanJson,
        advisorReplyEnc: reviewed(JSON.stringify({ version: 1, findings: [finding, { rule: 'incomplete' }] })),
        advisorReplyStatus: 'completed',
      });
      await service.advance(run);
      let [row] = await runRows(id);
      expect(row).toMatchObject({ status: 'validating' });
      // Malformed findings are dropped and named, not passed to the validator.
      expect(row!.error).toMatch(/finding 2 lacks/);
      const review = JSON.parse(await readFile(join(service.runDir(run), 'review.json'), 'utf8')) as { findings: unknown[] };
      expect(review.findings).toHaveLength(1);
      expect(JSON.parse(await readFile(join(service.runDir(run), 'report.request.json'), 'utf8'))).toEqual({ task: 'report' });

      await workerResult(run, 'report', { state: 'done', exit_code: 0, report: report([{ id: 'review:1', priority: 'P1', kind: 'review', rule: 'hierarchy', location: 'src/a.ts:1' }]) });
      await service.advance(run);
      [row] = await runRows(id);
      expect(row).toMatchObject({ status: 'completed', exitCode: 0 });
      expect(JSON.parse(row!.reportJson!).findings).toHaveLength(1);
    });

    it('falls back to the quick report when the worker rejects the review', async () => {
      const id = await newJob();
      const run = await insertRun(id, { status: 'validating', scanJson });
      await workerResult(run, 'report', { state: 'failed', exit_code: 1, stderr: 'schema violation' });
      await service.advance(run);
      const [row] = await runRows(id);
      expect(row).toMatchObject({ status: 'incomplete', reportJson: scanJson, exitCode: 1 });
      expect(row!.error).toContain('Review validation failed (exit 1): schema violation');
    });

    it('fails a review whose advisor ended without answering and closes the advisor session', async () => {
      const id = await newJob();
      const caller = randomUUID(), session = randomUUID();
      const run = await insertRun(id, { scanJson, advisorCallerId: caller, advisorSessionId: session });
      const statusFor = vi.spyOn(AdvisorService.prototype, 'statusFor')
        .mockResolvedValueOnce({ status: 'running' } as never)
        .mockResolvedValueOnce({ status: 'failed', diagnostic: { code: 'launch_timeout' } } as never);
      const closeFor = vi.spyOn(AdvisorService.prototype, 'closeFor').mockResolvedValue(undefined as never);
      // Still running: nothing changes.
      await service.advance(run);
      expect((await runRows(id))[0]!.status).toBe('reviewing');
      await service.advance(run);
      const [row] = await runRows(id);
      expect(row).toMatchObject({ status: 'failed', reportJson: scanJson });
      expect(row!.error).toContain('launch_timeout');
      expect(statusFor).toHaveBeenCalledWith(caller, session);
      expect(closeFor).toHaveBeenCalledWith(caller, session);
    });
  });

  describe('diffs and close', () => {
    it('refuses diffs that name no existing revision or need a second run', async () => {
      const id = await newJob();
      expect(await refusal(service.diff({ job_id: id, path: 'src/a.ts' }))).toMatchObject({ status: 404, code: 'slop_file_not_found' });
      await service.put({ job_id: id, path: 'src/a.ts', content: 'one\n' }, host);
      expect(await refusal(service.diff({ job_id: id, path: 'src/a.ts', to_rev: 9 }))).toMatchObject({ status: 404, code: 'slop_file_not_found' });
      expect(await refusal(service.diff({ job_id: id }))).toMatchObject({ status: 404, code: 'slop_run_not_found' });
      await insertRun(id, { status: 'completed' });
      expect(await refusal(service.diff({ job_id: id }))).toMatchObject({ status: 404, code: 'slop_run_not_found' });
      expect(await refusal(service.diff({ job_id: id, from_run: '1', to_run: '5' }))).toMatchObject({ status: 404 });
    });

    it('reports a screenshot change as binary without returning its bytes', async () => {
      const id = await newJob();
      await service.put({ job_id: id, path: 'shots/home.png', content: 'first' }, host);
      await service.put({ job_id: id, path: 'shots/home.png', content: 'second' }, host);
      const diff = await service.diff({ job_id: id, path: 'shots/home.png' });
      expect(diff).toMatchObject({ binary: true, changed: true, from_rev: 1, to_rev: 2 });
      expect(JSON.stringify(diff)).not.toContain('second');
    });

    it('closes a job, removes its blobs unless another job still uses them, and refuses a second close', async () => {
      const keep = await newJob(), drop = await newJob();
      const shared = await service.put({ job_id: keep, path: 'a.ts', content: 'shared body' }, host);
      await service.put({ job_id: drop, path: 'a.ts', content: 'shared body' }, host);
      const own = await service.put({ job_id: drop, path: 'b.ts', content: 'only here' }, host);
      expect(await service.close({ job_id: drop })).toEqual({ job_id: drop, closed: true });
      expect(await jobRow(drop)).toBeUndefined();
      expect(await fileRows(drop)).toEqual([]);
      expect(await exists(blobPath(digestOf(own)))).toBe(false);
      expect(await exists(blobPath(digestOf(shared)))).toBe(true);
      expect(await refusal(service.close({ job_id: drop }))).toMatchObject({ status: 404, code: 'slop_job_not_found' });
      expect(await fileRows(keep)).toHaveLength(1);
    });
  });
});
