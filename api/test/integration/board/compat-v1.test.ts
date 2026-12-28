/**
 * The 1.0 board tools over the new board (card #3 P5): the answers match the
 * 1.0 answers recorded in `test/fixtures/board-v1-wire.json`, value for value
 * after normalising ids and times, except for the deltas listed in
 * `ALLOWED_DELTAS`, each of which is a decision of the port.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { HostProjectsService } from '../../../src/services/host-projects.js';
import { SettingsService } from '../../../src/services/settings.js';
import { PROJECT_BOARD_ENABLED_FLAG } from '../../../src/services/board/module.js';
import { boardView } from '../../../src/routes/companion/tools.js';
import { connectNativeAgent } from '../../helpers/native-agent.js';
import { createIsolatedTestDb, isolatedDbTeardownTimeoutMs, readDbConfig, type TestDb } from '../../helpers/test-db.js';
import { sqlOwner, type SqlOwner } from '../../helpers/test-owner.js';
import { normaliseWire } from '../../helpers/board-v1-wire.js';
import { boardV1 } from '../../helpers/board-v1.js';
import type { Host } from '../../../src/db/schema.js';

const FIXTURE = JSON.parse(
  readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../../fixtures/board-v1-wire.json'), 'utf8'),
) as Record<string, unknown>;
const FQDN = 'ztest-board-v1.example';
const SLUG = 'ztest-board-v1';
// Its own database: the recorded directory answer lists every board there is.
const handle = readDbConfig() ? await createIsolatedTestDb('board') : null;

/**
 * The deliberate differences, by answer path. Anything else that differs from
 * the 1.0 answer fails the test.
 */
const ALLOWED_DELTAS: ReadonlyArray<[RegExp, string]> = [
  // 1.0 priority only sorted a lane; the board orders by prio and position, and
  // the import keeps every card normal. The adapters accept it and report 0.
  [/\.priority$/, 'priority is not stored'],
  // 1.0 left the holder's host out of the card in its own write answers.
  [/^(claim|claim_unready|move|update)\.card\.claim\.host$/, 'write answers name the host'],
  // A card someone holds is fenced now; the reason says so instead of "nothing stops you".
  [/^claim_busy\.reason$/, 'fenced card'],
  // The 1.0 capture moved and edited card 1 as the bare host while chris held it;
  // the adapter fences that, so here chris (the holder) moves and edits it.
  [/^(move|update)\.card\.claim\.yours$/, 'the holder moves its own card'],
  // A released lease leaves no trace on the card: no claim, like a card never claimed.
  [/^admin_board\.columns\.\d+\.cards\.\d+\.claim$/, 'released claims read as none'],
  // New fields of the summary block.
  [/^summary\.(template|waiting_for_you)$/, 'summary names the template and the cards waiting for you'],
];
const allowed = (path: string) => ALLOWED_DELTAS.some(([pattern]) => pattern.test(path));


/** Every difference between a 1.0 answer and the adapter's, as `path: [1.0, adapter]`. */
function differences(want: unknown, got: unknown, path = ''): Record<string, [unknown, unknown]> {
  if (want && got && typeof want === 'object' && typeof got === 'object' && Array.isArray(want) === Array.isArray(got)) {
    const out: Record<string, [unknown, unknown]> = {};
    const keys = new Set([...Object.keys(want), ...Object.keys(got)]);
    for (const key of keys) Object.assign(out, differences((want as Record<string, unknown>)[key], (got as Record<string, unknown>)[key], `${path}.${key}`));
    return out;
  }
  return JSON.stringify(want) === JSON.stringify(got) ? {} : { [path]: [want, got] };
}

describe.skipIf(!handle)('the 1.0 board tools over the new board', () => {
  let db: TestDb;
  let owner: SqlOwner;
  let host: Host;
  const exec = async (q: string) => db.execute(sql.raw(q));
  const rows = (res: unknown): Array<Record<string, unknown>> => {
    const first = Array.isArray(res) ? (res[0] as unknown) : res;
    return Array.isArray(first) ? (first as Array<Record<string, unknown>>) : [];
  };
  const out: Record<string, unknown> = {};

  beforeAll(async () => {
    db = handle!.db;
    const now = new Date().toISOString();
    for (const row of rows(await exec(`SELECT id FROM coord_projects WHERE slug = '${SLUG}'`))) {
      const id = row['id'];
      const boards = rows(await exec(`SELECT id FROM board_boards WHERE project_id = ${id}`)).map((b) => `'${b['id']}'`);
      if (boards.length)
        for (const table of ['board_columns', 'board_cards', 'board_leases', 'board_labels', 'board_evidence', 'board_comments'])
          await exec(`DELETE FROM ${table} WHERE board_id IN (${boards.join(',')})`);
      for (const table of ['board_card_deps', 'board_boards', 'board_imports', 'board_questions', 'coord_project_cards', 'coord_project_board_columns', 'coord_project_boards', 'coord_project_events'])
        await exec(`DELETE FROM ${table} WHERE project_id = ${id}`);
      await exec(`DELETE FROM coord_projects WHERE id = ${id}`);
    }
    await exec(`DELETE FROM hosts WHERE fqdn = '${FQDN}'`);
    await exec(
      `INSERT INTO hosts (fqdn, api_key, engines, status, secure, created_at, updated_at)
       VALUES ('${FQDN}', SHA2('${FQDN}', 256), 'codex,claude,grok,kimi', 'active', 1, '${now}', '${now}')`,
    );
    host = rows(await exec(`SELECT id, fqdn FROM hosts WHERE fqdn = '${FQDN}'`))[0] as unknown as Host;
    await exec(`INSERT INTO coord_projects (slug, roster_markdown, latest_event_seq, created_at, updated_at) VALUES ('${SLUG}', '', 0, '${now}', '${now}')`);
    owner = await sqlOwner(db);

    const projects = new HostProjectsService(owner.db);
    const settings = new SettingsService(owner.db);
    const board = boardV1(owner.db);
    await settings.setFlag(PROJECT_BOARD_ENABLED_FLAG, false, { publish: false });
    out.list_disabled = await board.listBoards({}, host);
    out.summary_disabled = await board.summaryFor(SLUG, host, { username: 'chris', worktree_path: '/srv/a' });
    await settings.setFlag(PROJECT_BOARD_ENABLED_FLAG, true, { publish: false });
    await settings.setFlag('agent_messaging_enabled', true, { publish: false });
    const chris = await connectNativeAgent(db, owner, { hostId: host.id, engine: 'claude', username: 'chris', worktree: '/srv/a' });
    const dana = await connectNativeAgent(db, owner, { hostId: host.id, engine: 'codex', username: 'dana', worktree: '/srv/b' });

    out.create = await board.createCard({ slug: SLUG, title: 'First', detail: 'd1', labels: ['api'], priority: 2, due_at: '2027-01-02T03:04:05Z' }, host);
    out.create_dependent = await board.createCard({ slug: SLUG, title: 'Second', depends_on: [1] }, host);
    out.claim = await chris.as(() => board.claimCard({ slug: SLUG, card: 1, role: 'code', ...chris.args, client_request_id: 'req-claim-1' }, host));
    out.claim_retry = await chris.as(() => board.claimCard({ slug: SLUG, card: 1, role: 'code', ...chris.args, client_request_id: 'req-claim-1' }, host));
    out.claim_busy = await dana.as(() => board.claimCard({ slug: SLUG, card: 1, role: 'review', ...dana.args }, host));
    out.claim_unready = await dana.as(() => board.claimCard({ slug: SLUG, card: 2, role: 'code', ...dana.args }, host));
    out.move = await chris.as(() => board.moveCard({ slug: SLUG, card: 1, column: 'review', role: 'code', note: 'n' }, host));
    out.update = await chris.as(() => board.updateCard({ slug: SLUG, card: 1, title: 'First, renamed', labels: ['api', 'ui'], priority: 3, blocked_reason: null, due_at: null, depends_on: [] }, host));
    out.get = await chris.as(() => board.getCard({ slug: SLUG, card: 1, ...chris.args }, host));
    out.list_directory = await chris.as(() => board.listBoards({ ...chris.args, engine: 'claude' }, host));
    out.list_detail = await chris.as(() => board.listBoards({ slug: SLUG, ...chris.args }, host));
    out.summary = await chris.as(() => board.summaryFor(SLUG, host, chris.args));
    out.release_bare = await chris.as(() => board.releaseCard({ slug: SLUG, card: 1 }, host));
    out.release_blocked = await dana.as(() => board.releaseCard({ slug: SLUG, card: 2, resolution: 'blocked', note: 'waits on #1' }, host));
    await chris.as(() => board.claimCard({ slug: SLUG, card: 1, role: 'verify', ...chris.args }, host));
    out.release_done = await chris.as(() => board.releaseCard({ slug: SLUG, card: 1, resolution: 'done', note: 'shipped' }, host));
    out.todo_create = await projects.createTodo(SLUG, { title: 'Todo', detail: 'td' }, host);
    out.todo_update = await projects.updateTodo(SLUG, 3, { title: 'Todo, renamed', detail: 'td2' }, host);
    out.todo_done = await projects.setTodoDone(SLUG, 3, true, host);
    out.todo_undone = await projects.setTodoDone(SLUG, 3, false, host);
    await chris.as(() => board.claimCard({ slug: SLUG, card: 3, role: 'plan', ...chris.args }, host));
    out.admin_board = await board.adminBoard(SLUG);
    out.companion_board = boardView(await board.adminBoard(SLUG));
    out.admin_force_release = await board.adminForceRelease(SLUG, 3, 'stuck');
    out.admin_create = await board.createCard({ slug: SLUG, title: 'From the console', column: 'planning' }, null);
    out.admin_archive = await board.archiveCard({ slug: SLUG, card: 4 });
  });

  afterAll(async () => {
    owner?.close();
    await handle?.close();
  }, isolatedDbTeardownTimeoutMs);

  it('answers what 1.0 answered', () => {
    const got = normaliseWire(out) as Record<string, unknown>;
    const diff: Record<string, [unknown, unknown]> = {};
    for (const key of Object.keys(got)) Object.assign(diff, differences(FIXTURE[key], got[key], key));
    const unexpected = Object.fromEntries(Object.entries(diff).filter(([path]) => !allowed(path)));
    expect(unexpected).toEqual({});
    // Every recorded call was replayed, and each allowed delta still occurs.
    expect(Object.keys(got).sort()).toEqual(Object.keys(FIXTURE).filter((key) => key !== 'admin_state').sort());
    for (const [pattern, reason] of ALLOWED_DELTAS) expect(Object.keys(diff).some((path) => pattern.test(path)), reason).toBe(true);
  });
});
