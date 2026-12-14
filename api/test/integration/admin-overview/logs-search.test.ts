import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { DashboardStatsService } from '../../../src/services/dashboard-stats.js';
import { getTestDb, type TestDb } from '../../helpers/test-db.js';

/**
 * The Activity page used to load the newest 500 audit rows and filter them in
 * the browser, so a window or a search older than those rows silently found
 * nothing. The filters now run in SQL; this is the only suite that proves it,
 * because the in-memory fakes cannot evaluate LIKE, GROUP BY or OFFSET.
 */
const handle = await getTestDb();
const FQDN = 'ztest-logs-search.example.org';
const NOW = Date.parse('2026-08-10T12:00:00.000Z');
const iso = (msAgo: number) => new Date(NOW - msAgo).toISOString();

describe.skipIf(!handle)('GET /admin/logs filters over a real database', () => {
  let db: TestDb;
  let svc: DashboardStatsService;
  let hostId: number;
  const exec = async (q: string) => db.execute(sql.raw(q));

  beforeAll(async () => {
    db = handle!.db;
    svc = new DashboardStatsService(db);
    await exec(`DELETE FROM logs`);
    await exec(`DELETE FROM hosts WHERE fqdn = '${FQDN}'`);
    await exec(
      `INSERT INTO hosts (fqdn, api_key, status, created_at, updated_at) VALUES ('${FQDN}', SHA2('${FQDN}', 256), 'active', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
    );
    const res = (await exec(`SELECT id FROM hosts WHERE fqdn = '${FQDN}'`)) as unknown as Array<Array<{ id: number }>>;
    hostId = Number(res[0]![0]!.id);
    // 600 filler rows, one per second back from now (the 301st sits exactly on the 5 minute edge), so the one old row is far outside any "newest 500".
    const values: string[] = [];
    for (let i = 0; i < 600; i++) values.push(`(NULL, 'host.filler', '{"n":${i}}', '${iso(i * 1000)}')`);
    values.push(`(${hostId}, 'admin.skill.update', '{"note":"needle_100%"}', '${iso(20 * 24 * 3600_000)}')`);
    values.push(`(NULL, 'project:changelog', '{}', '${iso(3 * 24 * 3600_000)}')`);
    await exec(`INSERT INTO logs (host_id, action, details, created_at) VALUES ${values.join(',')}`);
  });

  afterAll(async () => {
    await exec(`DELETE FROM logs`);
    await exec(`DELETE FROM hosts WHERE fqdn = '${FQDN}'`);
    await handle?.pool.end();
  });

  const search = (extra: Partial<Parameters<DashboardStatsService['searchLogs']>[0]> = {}) =>
    svc.searchLogs({ limit: 50, offset: 0, now: NOW, ...extra });

  it('finds an entry older than the newest 500 rows by search', async () => {
    const found = await search({ q: 'needle_100%' });
    expect(found.total).toBe(1);
    expect(found.rows[0]!.action).toBe('admin.skill.update');
  });

  it('treats LIKE wildcards in the search as plain text', async () => {
    expect((await search({ q: 'needle_1' })).total).toBe(1);
    expect((await search({ q: 'needle%1' })).total).toBe(0);
  });

  it('matches the host name', async () => {
    const found = await search({ q: 'logs-search.example' });
    expect(found.rows.map((r) => r.hostId)).toEqual([hostId]);
  });

  it('applies the time window to the whole log', async () => {
    expect((await search({ window: '7d' })).total).toBe(601);
    expect((await search({ window: '1h' })).total).toBe(600);
    expect((await search({ window: '5m' })).total).toBe(301);
    expect((await search()).total).toBe(602);
  });

  it('filters by host, system and action prefix', async () => {
    expect((await search({ host: String(hostId) })).total).toBe(1);
    expect((await search({ host: 'system' })).total).toBe(601);
    expect((await search({ prefix: 'admin' })).total).toBe(1);
    expect((await search({ prefix: 'project' })).total).toBe(1);
  });

  it('pages newest first and reports the match total', async () => {
    const first = await search({ limit: 50, offset: 0 });
    const last = await search({ limit: 50, offset: 600 });
    expect(first.rows).toHaveLength(50);
    expect(first.total).toBe(602);
    expect(last.rows).toHaveLength(2);
    expect(last.rows[1]!.action).toBe('admin.skill.update');
  });

  it('counts action groups under every filter but the group, and reports the oldest entry', async () => {
    const all = await search();
    expect(all.actionGroups).toEqual([
      { value: 'host', count: 600 },
      { value: 'admin', count: 1 },
      { value: 'project', count: 1 },
    ]);
    const recent = await search({ window: '7d', prefix: 'host' });
    expect(recent.actionGroups).toEqual([
      { value: 'host', count: 600 },
      { value: 'project', count: 1 },
    ]);
    expect(all.oldestAt).toBe(iso(20 * 24 * 3600_000));
  });
});
