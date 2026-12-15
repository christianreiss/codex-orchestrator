/**
 * One-off capture of the 1.0 board wire shapes (card #3 P5).
 *
 * Runs the 1.0 `ProjectBoardService` against MySQL through every call the
 * compatibility adapters replace and writes the normalised answers to
 * `test/fixtures/board-v1-wire.json`. The adapter tests compare the new
 * answers against that file. This test exists only in the commit that
 * records the fixture; the cutover deletes it together with the 1.0 service.
 *
 * Run: CAPTURE_BOARD_V1=1 with a test database.
 */
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PROJECT_BOARD_ENABLED_FLAG, ProjectBoardService } from '../../../src/services/project-board.js';
import { HostProjectsService } from '../../../src/services/host-projects.js';
import { SettingsService } from '../../../src/services/settings.js';
import { boardView } from '../../../src/routes/companion/tools.js';
import { connectNativeAgent } from '../../helpers/native-agent.js';
import { getTestDb, type TestDb } from '../../helpers/test-db.js';
import { sqlOwner, type SqlOwner } from '../../helpers/test-owner.js';
import { normaliseWire } from '../../helpers/board-v1-wire.js';
import type { Host } from '../../../src/db/schema.js';

const OUT = join(dirname(fileURLToPath(import.meta.url)), '../../fixtures/board-v1-wire.json');
const FQDN = 'ztest-board-v1.example';
const SLUG = 'ztest-board-v1';
const handle = process.env.CAPTURE_BOARD_V1 === '1' ? await getTestDb() : null;

describe.skipIf(!handle)('capture the 1.0 board wire shapes', () => {
  let db: TestDb;
  let owner: SqlOwner;
  let host: Host;
  const exec = async (q: string) => db.execute(sql.raw(q));
  const rows = (res: unknown): Array<Record<string, unknown>> => {
    const first = Array.isArray(res) ? (res[0] as unknown) : res;
    return Array.isArray(first) ? (first as Array<Record<string, unknown>>) : [];
  };

  beforeAll(async () => {
    db = handle!.db;
    const now = new Date().toISOString();
    for (const row of rows(await exec(`SELECT id FROM coord_projects WHERE slug = '${SLUG}'`))) {
      for (const table of ['coord_project_cards', 'coord_project_board_columns', 'coord_project_boards', 'coord_project_events', 'coord_project_todos'])
        await exec(`DELETE FROM ${table} WHERE project_id = ${row['id']}`);
      await exec(`DELETE FROM coord_projects WHERE id = ${row['id']}`);
    }
    await exec(`DELETE FROM hosts WHERE fqdn = '${FQDN}'`);
    await exec(
      `INSERT INTO hosts (fqdn, api_key, engines, status, secure, created_at, updated_at)
       VALUES ('${FQDN}', SHA2('${FQDN}', 256), 'codex,claude,grok,kimi', 'active', 1, '${now}', '${now}')`,
    );
    host = rows(await exec(`SELECT id, fqdn FROM hosts WHERE fqdn = '${FQDN}'`))[0] as unknown as Host;
    await exec(`INSERT INTO coord_projects (slug, roster_markdown, latest_event_seq, created_at, updated_at) VALUES ('${SLUG}', '', 0, '${now}', '${now}')`);
    owner = await sqlOwner(db);
  });

  afterAll(() => owner?.close());

  it('records every adapter answer of the 1.0 service', async () => {
    const projects = new HostProjectsService(owner.db);
    const settings = new SettingsService(owner.db);
    const board = new ProjectBoardService({ db: owner.db, projects, settings });
    const out: Record<string, unknown> = {};
    await settings.setFlag(PROJECT_BOARD_ENABLED_FLAG, false, { publish: false });
    out.list_disabled = await board.listBoards({}, host);
    out.summary_disabled = await board.summaryFor(SLUG, { hostId: host.id, username: 'chris', engine: 'claude', worktreePath: '/srv/a' });
    await settings.setFlag(PROJECT_BOARD_ENABLED_FLAG, true, { publish: false });
    await settings.setFlag('agent_messaging_enabled', true, { publish: false });
    const chris = await connectNativeAgent(db, owner, { hostId: host.id, engine: 'claude', username: 'chris', worktree: '/srv/a' });
    const dana = await connectNativeAgent(db, owner, { hostId: host.id, engine: 'codex', username: 'dana', worktree: '/srv/b' });

    out.create = await board.createCard({ slug: SLUG, title: 'First', detail: 'd1', labels: ['api'], priority: 2, due_at: '2027-01-02T03:04:05Z' }, host);
    out.create_dependent = await board.createCard({ slug: SLUG, title: 'Second', depends_on: [1] }, host);
    out.claim = await chris.as(() => board.claimCard({ slug: SLUG, card: 1, role: 'code', ...chris.args, client_request_id: 'req-claim-1' }, host, 'claude'));
    out.claim_retry = await chris.as(() => board.claimCard({ slug: SLUG, card: 1, role: 'code', ...chris.args, client_request_id: 'req-claim-1' }, host, 'claude'));
    out.claim_busy = await dana.as(() => board.claimCard({ slug: SLUG, card: 1, role: 'review', ...dana.args }, host, 'codex'));
    out.claim_unready = await dana.as(() => board.claimCard({ slug: SLUG, card: 2, role: 'code', ...dana.args }, host, 'codex'));
    out.move = await board.moveCard({ slug: SLUG, card: 1, column: 'review', role: 'code', note: 'n' }, host);
    out.update = await board.updateCard({ slug: SLUG, card: 1, title: 'First, renamed', labels: ['api', 'ui'], priority: 3, blocked_reason: null, due_at: null, depends_on: [] }, host);
    out.get = await chris.as(() => board.getCard({ slug: SLUG, card: 1, ...chris.args }, host));
    out.list_directory = await chris.as(() => board.listBoards({ ...chris.args, engine: 'claude' }, host));
    out.list_detail = await chris.as(() => board.listBoards({ slug: SLUG, ...chris.args }, host));
    out.summary = await board.summaryFor(SLUG, { hostId: host.id, username: 'chris', engine: 'claude', worktreePath: '/srv/a' });
    out.release_bare = await chris.as(() => board.releaseCard({ slug: SLUG, card: 1 }, host));
    out.release_blocked = await dana.as(() => board.releaseCard({ slug: SLUG, card: 2, resolution: 'blocked', note: 'waits on #1' }, host));
    await chris.as(() => board.claimCard({ slug: SLUG, card: 1, role: 'verify', ...chris.args }, host, 'claude'));
    out.release_done = await chris.as(() => board.releaseCard({ slug: SLUG, card: 1, resolution: 'done', note: 'shipped' }, host));
    out.todo_create = await projects.createTodo(SLUG, { title: 'Todo', detail: 'td' }, host);
    out.todo_update = await projects.updateTodo(SLUG, 3, { title: 'Todo, renamed', detail: 'td2' }, host);
    out.todo_done = await projects.setTodoDone(SLUG, 3, true, host);
    out.todo_undone = await projects.setTodoDone(SLUG, 3, false, host);
    await chris.as(() => board.claimCard({ slug: SLUG, card: 3, role: 'plan', ...chris.args }, host, 'claude'));
    out.admin_board = await board.adminBoard(SLUG);
    out.companion_board = boardView(await board.adminBoard(SLUG));
    out.admin_force_release = await board.adminForceRelease(SLUG, 3, 'stuck');
    out.admin_create = await board.createCard({ slug: SLUG, title: 'From the console', column: 'planning' }, null);
    out.admin_archive = await board.archiveCard({ slug: SLUG, card: 4 }, null);
    out.admin_state = await board.adminState();

    writeFileSync(OUT, JSON.stringify(normaliseWire(out), null, 2) + '\n');
    expect(Object.keys(out).length).toBeGreaterThan(20);
  });
});
