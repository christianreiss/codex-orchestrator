import { afterAll, describe, it, expect, beforeAll, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { sql } from 'drizzle-orm';
import {
  PROJECT_BOARD_ENABLED_FLAG,
  ProjectBoardService,
  actorFromHost,
} from '../../../src/services/project-board.js';
import { HostProjectsService } from '../../../src/services/host-projects.js';
import { SettingsService } from '../../../src/services/settings.js';
import { connectNativeAgent } from '../../helpers/native-agent.js';
import { getTestDb, type TestDb } from '../../helpers/test-db.js';
import { sqlOwner, type SqlOwner } from '../../helpers/test-owner.js';
import { splitSqlStatements } from '../../../src/db/migration-sql.js';
import type { Host } from '../../../src/db/schema.js';

/**
 * The project board against real MySQL. Everything here needs a database to
 * mean anything:
 *
 *  1. **Claim exclusivity.** There is no lease table: the live claim is the
 *     card row. The owner decides every command in turn, and the stored row has
 *     to agree with the winner it named.
 *  2. **Who may hold and free a card.** A claim belongs to the connected session
 *     that took it. Losing the connection must NOT free the card, because the
 *     agent may still be working; only its holder or an operator gives it back.
 *     Claims stored before that rule keep the deadline they were given.
 *  3. **Card events reaching `project_changes`.** The load-bearing claim of the
 *     whole design — the reason there is no card-history table. If board
 *     activity did not flow into the existing per-project log, agents would need
 *     a second sync surface nobody built.
 *  4. **One transaction per command.** A card command that wrote its event
 *     through a second connection would not deadlock and would not error; it
 *     would wait out `innodb_lock_wait_timeout` on the project row. Only a real
 *     database can catch that.
 *  5. **The todo shim.** That `project_todo_done(<old id>)` still moves the
 *     right card is the promise migration 0026 makes to every existing caller.
 *  6. **Migration idempotency**, which the fake cannot judge because it enforces
 *     no unique key.
 */

const MIGRATION = join(
  dirname(fileURLToPath(import.meta.url)),
  '../../../src/db/migrations/',
  '0026_add_project_board.sql',
);

const FQDN = 'ztest-board.example';
const SLUG = 'ztest-board';

const handle = await getTestDb();

describe.skipIf(!handle)('project board against a real database', () => {
  let db: TestDb;
  let owner: SqlOwner;
  let board: ProjectBoardService;
  let projects: HostProjectsService;
  let host: Host;
  let projectId: number;

  const exec = async (q: string) => db.execute(sql.raw(q));
  const rowsOf = (res: unknown): Array<Record<string, unknown>> => {
    const first = Array.isArray(res) ? (res[0] as unknown) : res;
    return Array.isArray(first) ? (first as Array<Record<string, unknown>>) : [];
  };

  type Agent = Awaited<ReturnType<typeof connectNativeAgent>>;
  const agent = (username: string, worktree: string, engine = 'claude'): Promise<Agent> =>
    connectNativeAgent(db, owner, { hostId: host.id, engine, username, worktree });

  const claim = (card: number | string, role: string, who: Agent, extra: Record<string, unknown> = {}) =>
    who.as(() => board.claimCard({ slug: SLUG, card, role, ...who.args, ...extra }, host)) as Promise<Record<string, unknown>>;

  const release = (card: number, who: Agent, extra: Record<string, unknown> = {}) =>
    who.as(() => board.releaseCard({ slug: SLUG, card, ...extra }, host)) as Promise<Record<string, unknown>>;

  /** A claim from before claims belonged to a connection: it has a deadline and no session. */

  const latestSeq = async () =>
    Number(rowsOf(await exec(`SELECT latest_event_seq s FROM coord_projects WHERE id = ${projectId}`))[0]!['s']);

  const eventCount = async (action: string) =>
    rowsOf(
      await exec(
        `SELECT action FROM coord_project_events WHERE project_id = ${projectId} AND entity_type = 'card' AND action = '${action}'`,
      ),
    ).length;

  type Board = {
    columns: Array<{ cards: Array<{ number: number; claim: Record<string, unknown> | null }> }>;
    your_claims: unknown[];
  };
  const showBoard = async (args: Record<string, unknown> = {}) =>
    ((await board.listBoards({ slug: SLUG, ...args }, host)) as { boards: Board[] }).boards[0]!;
  const shownCard = (shown: Board, number: number) =>
    shown.columns.flatMap((column) => column.cards).find((card) => card.number === number);

  const cardRow = async (number: number): Promise<Record<string, unknown>> =>
    rowsOf(
      await exec(
        `SELECT * FROM coord_project_cards WHERE project_id = ${projectId} AND card_number = ${number}`,
      ),
    )[0]!;

  const columnKeyOf = async (number: number): Promise<string> => {
    const row = await cardRow(number);
    const col = rowsOf(await exec(`SELECT column_key FROM coord_project_board_columns WHERE id = '${row['column_id']}'`))[0]!;
    return String(col['column_key']);
  };

  beforeAll(async () => {
    db = handle!.db;
    for (const stmt of splitSqlStatements(readFileSync(MIGRATION, 'utf8'))) await exec(stmt);
    const now = new Date().toISOString();
    await exec(`DELETE FROM hosts WHERE fqdn = '${FQDN}'`);
    await exec(
      `INSERT INTO hosts (fqdn, api_key, engines, status, created_at, updated_at)
       VALUES ('${FQDN}', SHA2('${FQDN}', 256), 'codex,claude,grok,kimi', 'active', '${now}', '${now}')`,
    );
    host = rowsOf(await exec(`SELECT id, fqdn FROM hosts WHERE fqdn = '${FQDN}'`))[0] as unknown as Host;
    owner = await sqlOwner(db);
    projects = new HostProjectsService(owner.db);
    board = new ProjectBoardService({ db: owner.db, projects, settings: new SettingsService(owner.db) });
  });

  afterAll(() => {
    owner?.close();
  });

  beforeEach(async () => {
    const ids = rowsOf(await exec(`SELECT id FROM coord_projects WHERE slug = '${SLUG}'`));
    for (const row of ids) {
      await exec(`DELETE FROM coord_project_cards WHERE project_id = ${row['id']}`);
      await exec(`DELETE FROM coord_project_board_columns WHERE project_id = ${row['id']}`);
      await exec(`DELETE FROM coord_project_boards WHERE project_id = ${row['id']}`);
      await exec(`DELETE FROM coord_project_events WHERE project_id = ${row['id']}`);
      await exec(`DELETE FROM coord_project_todos WHERE project_id = ${row['id']}`);
      await exec(`DELETE FROM coord_projects WHERE id = ${row['id']}`);
    }
    // Sessions and addresses belong to the host and outlive a project.
    await exec(`DELETE FROM agent_sessions WHERE host_id = ${host.id}`);
    await exec(`DELETE FROM agent_bus_addresses WHERE host_id = ${host.id}`);
    const now = new Date().toISOString();
    await exec(
      `INSERT INTO coord_projects (slug, roster_markdown, latest_event_seq, created_at, updated_at)
       VALUES ('${SLUG}', '', 0, '${now}', '${now}')`,
    );
    projectId = Number(rowsOf(await exec(`SELECT id FROM coord_projects WHERE slug = '${SLUG}'`))[0]!['id']);
    await owner.sync();
    const settings = new SettingsService(owner.db);
    await settings.setFlag(PROJECT_BOARD_ENABLED_FLAG, true, { publish: false });
    await settings.setFlag('agent_messaging_enabled', true, { publish: false });
    await board.createCard({ slug: SLUG, title: 'Wire the arbiter', detail: 'd' }, host);
  });

  it('provisions the seven seeded lanes for a project created after the migration', async () => {
    const lanes = rowsOf(
      await exec(
        `SELECT column_key, position, is_intake, is_terminal, is_blocked FROM coord_project_board_columns
         WHERE project_id = ${projectId} ORDER BY position`,
      ),
    );
    expect(lanes.map((l) => l['column_key'])).toEqual([
      'backlog', 'planning', 'coding', 'review', 'verifying', 'done', 'blocked',
    ]);
    expect(lanes.filter((l) => Number(l['is_intake']) === 1)).toHaveLength(1);
    expect(lanes.filter((l) => Number(l['is_terminal']) === 1)).toHaveLength(1);
    expect(lanes.filter((l) => Number(l['is_blocked']) === 1)).toHaveLength(1);
    // The chain is what makes a bare release advance; a board seeded without it
    // would silently leave every released card where it was.
    const chain = rowsOf(
      await exec(
        `SELECT c.column_key AS src, n.column_key AS dst
         FROM coord_project_board_columns c
         LEFT JOIN coord_project_board_columns n ON n.id = c.default_next_column_id
         WHERE c.project_id = ${projectId} ORDER BY c.position`,
      ),
    );
    expect(chain.map((r) => [r['src'], r['dst']])).toEqual([
      ['backlog', 'planning'], ['planning', 'coding'], ['coding', 'review'],
      ['review', 'verifying'], ['verifying', 'done'], ['done', null], ['blocked', null],
    ]);
  });

  it('grants exactly one of two concurrent claims on the same card', async () => {
    // The property with no lease table behind it: the loser must see the
    // winner's claim, not a stale read of an unclaimed card.
    const chris = await agent('chris', '/srv/a'), dana = await agent('dana', '/srv/b');
    const [a, b] = await Promise.all([claim(1, 'code', chris), claim(1, 'review', dana)]);
    const claimed = [a, b].filter((r) => r['claimed'] === true);
    const refused = [a, b].filter((r) => r['claimed'] === false);
    expect(claimed).toHaveLength(1);
    expect(refused).toHaveLength(1);
    expect(String(refused[0]!['reason'])).toContain('Wire the arbiter');
    // And the row agrees with whoever won, rather than with the last writer.
    const row = await cardRow(1);
    const winner = a['claimed'] === true ? chris : dana;
    expect(row['claimed_by_username']).toBe(winner.args.username);
    expect(row['claim_session_id']).toBe(winner.sessionId);
    expect(row['claim_released_at']).toBeNull();
  });

  it('returns the original claim for a retried request instead of contending', async () => {
    const chris = await agent('chris', '/srv/a');
    const first = await claim(1, 'code', chris, { client_request_id: 'req-1' });
    const retry = await claim(1, 'code', chris, { client_request_id: 'req-1' });
    expect(first['claimed']).toBe(true);
    expect(retry['claimed']).toBe(true);
    expect(retry['retried']).toBe(true);
    // One claim event, not two: a retry that recorded a second would show the
    // board a contender that does not exist.
    expect(await eventCount('claim')).toBe(1);

    // The id belongs to the session that sent it, and only while its claim is
    // live: it neither opens the card to somebody else nor revives a released one.
    const dana = await agent('dana', '/srv/b');
    expect((await claim(1, 'review', dana, { client_request_id: 'req-1' }))['claimed']).toBe(false);
    await release(1, chris);
    const fresh = await claim(1, 'code', chris, { client_request_id: 'req-1' });
    expect(fresh['claimed']).toBe(true);
    expect(fresh['retried']).toBeUndefined();
    expect(await eventCount('claim')).toBe(2);
  });

  it('treats two sessions of one user on one host as two holders', async () => {
    const first = await agent('chris', '/srv/a'), second = await agent('chris', '/srv/z');
    expect((await claim(1, 'code', first))['claimed']).toBe(true);
    expect((await claim(1, 'code', second))['claimed']).toBe(false);
    expect((await cardRow(1))['claim_session_id']).toBe(first.sessionId);
  });

  it('writes nothing at all when it refuses a claim', async () => {
    await claim(1, 'code', await agent('chris', '/srv/a'));
    const dana = await agent('dana', '/srv/b');
    const before = await latestSeq();
    // A polling agent must not be able to fill the project's change log with its
    // own rejections, so a refusal consumes no sequence number either.
    for (let i = 0; i < 5; i++) expect((await claim(1, 'review', dana))['claimed']).toBe(false);
    expect(await latestSeq()).toBe(before);
  });

  it('keeps the unfiltered fleet directory compact while a named board lists cards', async () => {
    const chris = await agent('chris', '/srv/a');
    await claim(1, 'code', chris);
    const directory = await board.listBoards({ ...chris.args, engine: 'claude' }, host);
    const entry = (directory.boards as Array<{ project: string; columns: Array<Record<string, unknown>>; your_claims: unknown[] }>)
      .find((item) => item.project === SLUG)!;
    expect(entry.columns.some((column) => column.card_count === 1)).toBe(true);
    expect(entry.columns.every((column) => !('cards' in column))).toBe(true);
    expect(entry.your_claims).toEqual([expect.objectContaining({ number: 1 })]);
    const detailed = await board.listBoards({ slug: SLUG }, host);
    expect(JSON.stringify(detailed.boards)).toContain('"cards":');
  });

  it.each(['codex', 'claude', 'grok', 'kimi'])('keeps the card of a %s session that lost its connection, and says so', async (engine) => {
    const chris = await agent('chris', '/srv/a', engine), dana = await agent('dana', '/srv/b');
    await claim(1, 'code', chris);
    const mine = async () => shownCard(await showBoard(chris.args), 1)?.claim;
    expect(await mine()).toMatchObject({ held: true, yours: true, username: 'chris', ownership_state: 'active' });
    const before = await cardRow(1);
    const seq = await latestSeq();
    const claimed = (await board.adminState()).claimed;

    // A lost connection does not prove that the process ended, so nothing is
    // freed: not by reading, and not for the next agent that asks.
    chris.disconnect();
    expect(await mine()).toMatchObject({ held: true, yours: true, ownership_state: 'uncertain' });
    expect((await showBoard({ ...chris.args, unclaimed: true })).columns.flatMap((column) => column.cards)).toEqual([]);
    const summary = await board.summaryFor(SLUG, actorFromHost(host, chris.args, engine));
    expect(summary['your_claims']).toEqual([expect.objectContaining({ number: 1 })]);
    expect(summary['open_cards']).toEqual([expect.objectContaining({ number: 1, held_by: 'chris' })]);
    expect((await board.adminState()).claimed).toBe(claimed);
    expect((await claim(1, 'review', dana))['claimed']).toBe(false);
    expect(await cardRow(1)).toEqual(before);
    expect(await latestSeq()).toBe(seq);

    chris.reconnect();
    expect(await mine()).toMatchObject({ ownership_state: 'active' });
    await release(1, chris, { resolution: 'handoff' });
    expect((await claim(1, 'review', dana))['claimed']).toBe(true);
    expect(await cardRow(1)).toMatchObject({ claimed_by_username: 'dana', claim_session_id: dana.sessionId, claim_released_at: null });
  });

  it('lets only the holder or an operator give a held card back', async () => {
    const chris = await agent('chris', '/srv/a'), dana = await agent('dana', '/srv/b');
    await claim(1, 'code', chris);
    await expect(release(1, dana)).rejects.toMatchObject({ code: 'card_owner_uncertain' });
    expect((await cardRow(1))['claim_released_at']).toBeNull();
    chris.disconnect();
    await board.adminForceRelease(SLUG, 1, null);
    expect((await claim(1, 'review', dana))['claimed']).toBe(true);
  });

  it('renews a claim for its own session without moving its start', async () => {
    const chris = await agent('chris', '/srv/a');
    await claim(1, 'code', chris);
    const first = await cardRow(1);
    const again = await claim(1, 'review', chris);
    expect(again).toMatchObject({ claimed: true, renewed: true });
    const row = await cardRow(1);
    expect(row).toMatchObject({ claimed_at: first['claimed_at'], claim_role: 'review', claim_released_at: null });
    expect(await eventCount('claim')).toBe(1);
    expect(await eventCount('claim_renew')).toBe(1);
  });

  it('carries card activity into project_changes, which is why there is no history table', async () => {
    const before = await latestSeq();
    const chris = await agent('chris', '/srv/a');
    await claim(1, 'code', chris);
    await board.moveCard({ slug: SLUG, card: 1, column: 'coding', role: 'code' }, host);
    await release(1, chris);

    const changes = (await projects.listChanges(SLUG, before, host)) as { changes: Array<Record<string, unknown>> };
    const cards = changes.changes.filter((c) => c['entity_type'] === 'card');
    expect(cards.map((c) => c['action'])).toEqual(['claim', 'move', 'move', 'release']);
    // Every one addresses the card by its id, so a reader can follow one card
    // through the log without joining anything.
    expect(new Set(cards.map((c) => c['entity_id'])).size).toBe(1);
  });

  it.each(['blocked', 'handoff'])('releases a %s claim with a long note and preserves the full event note', async (resolution) => {
    const note = 'Investigating 🧪 '.repeat(40).trim();
    const chris = await agent('chris', '/srv/a');
    await claim(1, 'code', chris);
    const before = await latestSeq();
    const released = await release(1, chris, { resolution, note });
    expect(released.released).toBe(true);
    const row = await cardRow(1);
    expect(row['claim_released_at']).not.toBeNull();
    expect(Array.from(String(row['claim_release_reason']))).toHaveLength(255);
    expect(String(row['claim_release_reason'])).toMatch(/^Released: /);
    if (resolution === 'blocked') expect(Array.from(String(row['blocked_reason']))).toHaveLength(500);
    const changes = (await projects.listChanges(SLUG, before, host)) as { changes: Array<Record<string, unknown>> };
    const event = changes.changes.find((change) => change['action'] === 'release');
    expect(event).toBeDefined();
    expect((event!['payload'] as Record<string, unknown>)['note']).toBe(note);
  });

  it('preserves a long operator release reason in the event while bounding the row summary', async () => {
    const chris = await agent('chris', '/srv/a');
    await claim(1, 'code', chris);
    const reason = 'Awaiting external evidence. '.repeat(30).trim();
    const before = await latestSeq();
    expect((await board.adminForceRelease(SLUG, 1, reason)).released).toBe(true);
    const row = await cardRow(1);
    expect(row['claim_released_at']).not.toBeNull();
    expect(Array.from(String(row['claim_release_reason']))).toHaveLength(255);
    const changes = (await projects.listChanges(SLUG, before, host)) as { changes: Array<Record<string, unknown>> };
    const release = changes.changes.find((change) => change['action'] === 'force_release');
    expect((release!['payload'] as Record<string, unknown>)['reason']).toBe(`Released by an operator: ${reason}`);
  });

  it('advances a released card to the next lane without being told where', async () => {
    const chris = await agent('chris', '/srv/a');
    await claim(1, 'code', chris);
    await board.moveCard({ slug: SLUG, card: 1, column: 'coding', role: 'code' }, host);
    const released = await release(1, chris);
    expect((released['to_column'] as Record<string, unknown>)['key']).toBe('review');
    expect(await columnKeyOf(1)).toBe('review');
    // A handoff is not progress: somebody picks it up where it is.
    const dana = await agent('dana', '/srv/b');
    await claim(1, 'review', dana);
    await release(1, dana, { resolution: 'handoff' });
    expect(await columnKeyOf(1)).toBe('review');
  });

  it('releases the claim when a card reaches a terminal lane', async () => {
    const chris = await agent('chris', '/srv/a');
    await claim(1, 'code', chris);
    await release(1, chris, { resolution: 'done' });
    const row = await cardRow(1);
    expect(await columnKeyOf(1)).toBe('done');
    // A card nobody is working on must not keep a lease that has to time out.
    expect(row['claim_released_at']).not.toBeNull();
  });

  it('survives eight concurrent operations without waiting out a lock timeout', async () => {
    // A card command that recorded its event through a second connection would
    // not deadlock and would not error: it would block for the full
    // `innodb_lock_wait_timeout`, which is 50 seconds by default. Anything near
    // that here means one command uses two connections.
    for (let i = 2; i <= 8; i++) await board.createCard({ slug: SLUG, title: `card ${i}` }, host);
    const agents: Agent[] = [];
    for (let i = 0; i < 8; i++) agents.push(await agent(`agent-${i}`, `/srv/wt-${i}`));
    const started = Date.now();
    const results = await Promise.all(
      agents.map((who, i) =>
        claim(i + 1, 'code', who).then((r) =>
          board.moveCard({ slug: SLUG, card: i + 1, column: 'coding', role: 'code' }, host).then(() => r),
        ),
      ),
    );
    const elapsed = Date.now() - started;
    expect(results.every((r) => r['claimed'] === true)).toBe(true);
    expect(elapsed).toBeLessThan(20_000);
  }, 60_000);

  it('keeps a backfilled todo id pointing at the same work item', async () => {
    // The promise migration 0026 makes to every existing caller: the id did not
    // change, only what it points at.
    const created = (await projects.createTodo(SLUG, { title: 'From the todo API', detail: 'x' }, host)) as {
      todo: { id: number };
    };
    const id = created.todo.id;
    await projects.setTodoDone(SLUG, id, true, host);
    expect(await columnKeyOf(id)).toBe('done');

    const listed = await projects.projectDetail(SLUG);
    expect(listed.todos.find((t) => t.id === id)?.done).toBe(true);
  });

  it('leaves a card mid-pipeline alone when a todo caller marks it undone', async () => {
    // "Not finished" is already true of a card in Coding. Sending it back to
    // Backlog would silently discard its place in the pipeline.
    await board.moveCard({ slug: SLUG, card: 1, column: 'coding' }, host);
    await projects.setTodoDone(SLUG, 1, false, host);
    expect(await columnKeyOf(1)).toBe('coding');
    // A card that really is finished does move back.
    await board.moveCard({ slug: SLUG, card: 1, column: 'done' }, host);
    await projects.setTodoDone(SLUG, 1, false, host);
    expect(await columnKeyOf(1)).toBe('backlog');
  });

  it('re-applies migration 0026 without duplicating anything', async () => {
    const counts = async () =>
      rowsOf(
        await exec(
          `SELECT (SELECT COUNT(*) FROM coord_project_boards WHERE project_id = ${projectId}) b,
                  (SELECT COUNT(*) FROM coord_project_board_columns WHERE project_id = ${projectId}) c,
                  (SELECT COUNT(*) FROM coord_project_cards WHERE project_id = ${projectId}) k,
                  (SELECT next_card_number FROM coord_project_boards WHERE project_id = ${projectId} LIMIT 1) n`,
        ),
      )[0]!;
    const before = await counts();
    for (const stmt of splitSqlStatements(readFileSync(MIGRATION, 'utf8'))) await exec(stmt);
    expect(await counts()).toEqual(before);
  });
});
