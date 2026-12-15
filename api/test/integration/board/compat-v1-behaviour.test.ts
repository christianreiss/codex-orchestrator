/**
 * What the 1.0 board tools do over the new board (card #3 P5), against MySQL.
 * The cases of the 1.0 board's own test, ported, plus the deliberate changes:
 * a card someone holds is fenced, callers without an agent identity act on
 * free boards only, and a project whose 1.0 board is not imported yet keeps
 * its todos on the 1.0 tables.
 */
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { HostProjectsService } from '../../../src/services/host-projects.js';
import { SettingsService } from '../../../src/services/settings.js';
import { PROJECT_BOARD_ENABLED_FLAG } from '../../../src/services/board/module.js';
import { BoardError } from '../../../src/services/board/errors.js';
import { connectNativeAgent } from '../../helpers/native-agent.js';
import { getTestDb, type TestDb } from '../../helpers/test-db.js';
import { sqlOwner, type SqlOwner } from '../../helpers/test-owner.js';
import { boardV1 } from '../../helpers/board-v1.js';
import type { Host } from '../../../src/db/schema.js';

const FQDN = 'ztest-board-v1b.example';
const SLUG = 'ztest-board-v1b';
const handle = await getTestDb();

describe.skipIf(!handle)('the 1.0 board tools over the new board: behaviour', () => {
  let db: TestDb;
  let owner: SqlOwner;
  let board: ReturnType<typeof boardV1>;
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
  const claim = (card: number, role: string, who: Agent, extra: Record<string, unknown> = {}) =>
    who.as(() => board.claimCard({ slug: SLUG, card, role, ...who.args, ...extra }, host));
  const release = (card: number, who: Agent, extra: Record<string, unknown> = {}) =>
    who.as(() => board.releaseCard({ slug: SLUG, card, ...extra }, host));
  const latestSeq = async () => Number(rowsOf(await exec(`SELECT latest_event_seq s FROM coord_projects WHERE id = ${projectId}`))[0]!['s']);
  const card = (number: number) =>
    owner.runtime.state
      .snapshot()
      .table('boardCards')
      .all()
      .find((row) => row.projectId === projectId && row.number === number)!;
  const columnKeyOf = (number: number) => owner.runtime.state.snapshot().table('boardColumns').get(card(number).columnId)!.columnKey;
  const lease = (number: number) =>
    owner.runtime.state
      .snapshot()
      .table('boardLeases')
      .by('cardId', card(number).id)
      .find((row) => !row.releasedAt);
  const shownClaim = async (who: Agent, number: number) => {
    const listed = (await who.as(() => board.listBoards({ slug: SLUG, ...who.args }, host))) as {
      boards: Array<{ columns: Array<{ cards: Array<{ number: number; claim: Record<string, unknown> | null }> }> }>;
    };
    return listed.boards[0]!.columns.flatMap((column) => column.cards).find((entry) => entry.number === number)?.claim;
  };
  const refusal = async (promise: Promise<unknown>) => {
    try {
      await promise;
    } catch (error) {
      return error as BoardError;
    }
    throw new Error('expected a refusal');
  };

  async function wipe(slug: string) {
    for (const row of rowsOf(await exec(`SELECT id FROM coord_projects WHERE slug = '${slug}'`))) {
      const id = row['id'];
      const boards = rowsOf(await exec(`SELECT id FROM board_boards WHERE project_id = ${id}`)).map((b) => `'${b['id']}'`);
      if (boards.length)
        for (const table of ['board_columns', 'board_cards', 'board_leases', 'board_labels', 'board_evidence', 'board_comments'])
          await exec(`DELETE FROM ${table} WHERE board_id IN (${boards.join(',')})`);
      for (const table of ['board_card_deps', 'board_boards', 'board_imports', 'board_questions', 'coord_project_cards', 'coord_project_board_columns', 'coord_project_boards', 'coord_project_events'])
        await exec(`DELETE FROM ${table} WHERE project_id = ${id}`);
      await exec(`DELETE FROM coord_projects WHERE id = ${id}`);
    }
  }

  beforeAll(async () => {
    db = handle!.db;
    const now = new Date().toISOString();
    await exec(`DELETE FROM hosts WHERE fqdn = '${FQDN}'`);
    await exec(
      `INSERT INTO hosts (fqdn, api_key, engines, status, secure, created_at, updated_at)
       VALUES ('${FQDN}', SHA2('${FQDN}', 256), 'codex,claude,grok,kimi', 'active', 1, '${now}', '${now}')`,
    );
    host = rowsOf(await exec(`SELECT id, fqdn FROM hosts WHERE fqdn = '${FQDN}'`))[0] as unknown as Host;
  });

  afterAll(() => owner?.close());

  beforeEach(async () => {
    owner?.close();
    await wipe(SLUG);
    await exec(`DELETE FROM agent_sessions WHERE host_id = ${host.id}`);
    await exec(`DELETE FROM agent_bus_addresses WHERE host_id = ${host.id}`);
    const now = new Date().toISOString();
    await exec(`INSERT INTO coord_projects (slug, roster_markdown, latest_event_seq, created_at, updated_at) VALUES ('${SLUG}', '', 0, '${now}', '${now}')`);
    projectId = Number(rowsOf(await exec(`SELECT id FROM coord_projects WHERE slug = '${SLUG}'`))[0]!['id']);
    owner = await sqlOwner(db);
    projects = new HostProjectsService(owner.db);
    board = boardV1(owner.db);
    const settings = new SettingsService(owner.db);
    await settings.setFlag(PROJECT_BOARD_ENABLED_FLAG, true, { publish: false });
    await settings.setFlag('agent_messaging_enabled', true, { publish: false });
    await board.createCard({ slug: SLUG, title: 'Wire the arbiter', detail: 'd' }, host);
  });

  it('gives a project its seven lanes on first use, chained so a bare release advances', async () => {
    const columns = owner.runtime.state
      .snapshot()
      .table('boardColumns')
      .all()
      .filter((row) => row.projectId === projectId)
      .sort((a, b) => a.position - b.position);
    expect(columns.map((column) => column.columnKey)).toEqual(['backlog', 'planning', 'coding', 'review', 'verifying', 'done', 'blocked']);
    const key = (id: string | null) => columns.find((column) => column.id === id)?.columnKey ?? null;
    expect(columns.map((column) => [column.columnKey, key(column.defaultNextColumnId)])).toEqual([
      ['backlog', 'planning'], ['planning', 'coding'], ['coding', 'review'],
      ['review', 'verifying'], ['verifying', 'done'], ['done', null], ['blocked', null],
    ]);
    // The card the host created without a session is attributed to the host.
    expect(card(1).createdById).toBe(`legacy:host:${host.id}`);
  });

  it('grants exactly one of two concurrent claims on the same card', async () => {
    const chris = await agent('chris', '/srv/a'), dana = await agent('dana', '/srv/b');
    const [a, b] = await Promise.all([claim(1, 'code', chris), claim(1, 'review', dana)]);
    expect([a, b].filter((r) => r['claimed'] === true)).toHaveLength(1);
    const refused = [a, b].find((r) => r['claimed'] === false)!;
    expect(String(refused['reason'])).toContain('Wire the arbiter');
    const winner = a['claimed'] === true ? chris : dana;
    expect(lease(1)).toMatchObject({ holderId: `agent:${winner.addressId}`, sessionId: winner.sessionId });
  });

  it('answers a retried claim with the claim, and claims afresh once it was released', async () => {
    const chris = await agent('chris', '/srv/a');
    expect(await claim(1, 'code', chris, { client_request_id: 'req-claim-1' })).toMatchObject({ claimed: true, renewed: false });
    expect(await claim(1, 'code', chris, { client_request_id: 'req-claim-1' })).toMatchObject({ claimed: true, retried: true });
    expect(card(1).leaseGeneration).toBe(1);
    const dana = await agent('dana', '/srv/b');
    expect((await claim(1, 'review', dana, { client_request_id: 'req-claim-1' }))['claimed']).toBe(false);
    await release(1, chris, { resolution: 'handoff' });
    const fresh = await claim(1, 'code', chris, { client_request_id: 'req-claim-1' });
    expect(fresh).toMatchObject({ claimed: true, renewed: false });
    expect(fresh['retried']).toBeUndefined();
    expect(card(1).leaseGeneration).toBe(2);
  });

  it('treats two sessions of one user on one host as two holders', async () => {
    const first = await agent('chris', '/srv/a'), second = await agent('chris', '/srv/z');
    expect((await claim(1, 'code', first))['claimed']).toBe(true);
    expect((await claim(1, 'code', second))['claimed']).toBe(false);
    expect(lease(1)?.sessionId).toBe(first.sessionId);
  });

  it('writes nothing at all when it declines a claim or a move', async () => {
    await claim(1, 'code', await agent('chris', '/srv/a'));
    const dana = await agent('dana', '/srv/b');
    const before = await latestSeq();
    const revision = card(1).revision;
    for (let i = 0; i < 3; i++) expect((await claim(1, 'review', dana))['claimed']).toBe(false);
    // A move by somebody else is declined the same way now: the card is fenced.
    expect(await dana.as(() => board.moveCard({ slug: SLUG, card: 1, column: 'review' }, host))).toMatchObject({ claimed: false });
    expect(await board.moveCard({ slug: SLUG, card: 1, column: 'review' }, host)).toMatchObject({ claimed: false });
    expect(await latestSeq()).toBe(before);
    expect(card(1).revision).toBe(revision);
    expect(columnKeyOf(1)).toBe('backlog');
  });

  it('refuses an edit of a card somebody else holds with claim_busy', async () => {
    await claim(1, 'code', await agent('chris', '/srv/a'));
    const error = await refusal(board.updateCard({ slug: SLUG, card: 1, title: 'Taken' }, host));
    expect(error).toBeInstanceOf(BoardError);
    expect(error.boardCode).toBe('claim_busy');
    expect(error.retryable).toBe(true);
    expect(card(1).title).toBe('Wire the arbiter');
  });

  it('lets a host without a session create, move and edit free cards, holding no lease', async () => {
    const created = await board.createCard({ slug: SLUG, title: 'Anonymous', depends_on: [1] }, host);
    const number = (created['card'] as { number: number }).number;
    expect((await board.moveCard({ slug: SLUG, card: number, column: 'coding' }, host))['to_column']).toMatchObject({ key: 'coding' });
    await board.updateCard({ slug: SLUG, card: number, title: 'Anonymous, edited' }, host);
    expect(card(number)).toMatchObject({ title: 'Anonymous, edited', leaseGeneration: 0, createdById: `legacy:host:${host.id}` });
    expect(owner.runtime.state.snapshot().table('boardLeases').by('cardId', card(number).id)).toEqual([]);
    // Claiming needs an agent identity.
    expect((await refusal(board.claimCard({ slug: SLUG, card: number, role: 'code' }, host))).boardCode).toBe('board_identity_required');
  });

  it('keeps the unfiltered fleet directory compact while a named board lists cards', async () => {
    const chris = await agent('chris', '/srv/a');
    await claim(1, 'code', chris);
    const directory = (await chris.as(() => board.listBoards({ ...chris.args }, host))) as {
      boards: Array<{ project: string; columns: Array<Record<string, unknown>>; your_claims: unknown[] }>;
    };
    const entry = directory.boards.find((item) => item.project === SLUG)!;
    expect(entry.columns.some((column) => column.card_count === 1)).toBe(true);
    expect(entry.columns.every((column) => !('cards' in column))).toBe(true);
    expect(entry.your_claims).toEqual([expect.objectContaining({ number: 1 })]);
    expect(JSON.stringify((await board.listBoards({ slug: SLUG }, host)).boards)).toContain('"cards":');
  });

  it.each(['codex', 'claude', 'grok', 'kimi'])('keeps the card of a %s session that lost its connection, and says so', async (engine) => {
    const chris = await agent('chris', '/srv/a', engine), dana = await agent('dana', '/srv/b');
    await claim(1, 'code', chris);
    expect(await shownClaim(chris, 1)).toMatchObject({ held: true, yours: true, username: 'chris', ownership_state: 'active' });
    const seq = await latestSeq();
    chris.disconnect();
    // Detached, the lease lives on for the grace period: still held, now uncertain.
    expect(await shownClaim(chris, 1)).toMatchObject({ held: true, yours: true, ownership_state: 'uncertain' });
    const summary = await chris.as(() => board.summaryFor(SLUG, host, chris.args));
    expect(summary['your_claims']).toEqual([expect.objectContaining({ number: 1 })]);
    expect(summary['open_cards']).toEqual([expect.objectContaining({ number: 1, held_by: 'chris' })]);
    expect((await claim(1, 'review', dana))['claimed']).toBe(false);
    expect(await latestSeq()).toBe(seq);
    chris.reconnect();
    expect(await shownClaim(chris, 1)).toMatchObject({ ownership_state: 'active' });
    await release(1, chris, { resolution: 'handoff' });
    expect((await claim(1, 'review', dana))['claimed']).toBe(true);
    expect(lease(1)).toMatchObject({ holderId: `agent:${dana.addressId}`, sessionId: dana.sessionId });
  });

  it('lets only the holder or an operator give a held card back', async () => {
    const chris = await agent('chris', '/srv/a'), dana = await agent('dana', '/srv/b');
    await claim(1, 'code', chris);
    expect((await refusal(release(1, dana))).boardCode).toBe('claim_busy');
    expect(lease(1)).toBeDefined();
    chris.disconnect();
    const reason = 'Awaiting external evidence. '.repeat(10).trim();
    expect(await board.adminForceRelease(SLUG, 1, reason)).toMatchObject({ released: true, card: { claim: { held: false } } });
    expect(lease(1)).toBeUndefined();
    const [taken] = rowsOf(
      await exec(`SELECT payload_json p FROM coord_project_events WHERE project_id = ${projectId} AND action = 'claim.taken_over'`),
    );
    const payload = typeof taken!['p'] === 'string' ? JSON.parse(taken!['p'] as string) : taken!['p'];
    expect(payload).toMatchObject({ mode: 'break', reason: `Released by an operator: ${reason}` });
    expect((await claim(1, 'review', dana))['claimed']).toBe(true);
  });

  it('renews a claim for its own session without moving its start', async () => {
    const chris = await agent('chris', '/srv/a');
    await claim(1, 'code', chris);
    const first = lease(1)!;
    expect(await claim(1, 'review', chris)).toMatchObject({ claimed: true, renewed: true });
    expect(lease(1)).toMatchObject({ id: first.id, acquiredAt: first.acquiredAt, generation: 1 });
  });

  it('carries card activity into project_changes as board events', async () => {
    const before = await latestSeq();
    const chris = await agent('chris', '/srv/a');
    await claim(1, 'code', chris);
    await chris.as(() => board.moveCard({ slug: SLUG, card: 1, column: 'coding', role: 'code' }, host));
    await release(1, chris);
    const changes = (await projects.listChanges(SLUG, before, host)) as { changes: Array<Record<string, unknown>> };
    const events = changes.changes.filter((change) => change['event_type'] === 'board');
    expect(events.map((change) => change['action'])).toEqual(['claim.acquired', 'card.moved', 'card.moved', 'claim.released']);
  });

  it.each(['blocked', 'handoff'])('releases a %s claim with a long note and keeps the note in the event', async (resolution) => {
    const note = 'Investigating 🧪 '.repeat(40).trim();
    const chris = await agent('chris', '/srv/a');
    await claim(1, 'code', chris);
    const before = await latestSeq();
    const released = await release(1, chris, { resolution, note });
    expect(released).toMatchObject({ released: true, card: { claim: { held: false } } });
    expect(String((released['card'] as { claim: { release_reason: string } }).claim.release_reason)).toMatch(/^Released: /);
    expect(lease(1)).toBeUndefined();
    if (resolution === 'blocked') {
      expect(columnKeyOf(1)).toBe('blocked');
      expect(card(1).blockedReason).toBe(note.slice(0, 500));
      const changes = (await projects.listChanges(SLUG, before, host)) as { changes: Array<Record<string, unknown>> };
      const moved = changes.changes.find((change) => change['action'] === 'card.moved')!;
      expect(((moved['payload'] as Record<string, unknown>)['params'] as Record<string, unknown>)['note']).toBe(note);
    } else expect(columnKeyOf(1)).toBe('backlog');
  });

  it('advances a released card to the next lane without being told where, and leaves a handoff in place', async () => {
    const chris = await agent('chris', '/srv/a');
    await claim(1, 'code', chris);
    await chris.as(() => board.moveCard({ slug: SLUG, card: 1, column: 'coding', role: 'code' }, host));
    const released = await release(1, chris);
    expect(released['to_column']).toMatchObject({ key: 'review' });
    expect(released['advisories']).toEqual([]);
    expect(columnKeyOf(1)).toBe('review');
    const dana = await agent('dana', '/srv/b');
    await claim(1, 'review', dana);
    await release(1, dana, { resolution: 'handoff' });
    expect(columnKeyOf(1)).toBe('review');
  });

  it('ends the claim when a card reaches the terminal lane', async () => {
    const chris = await agent('chris', '/srv/a');
    await claim(1, 'code', chris);
    await chris.as(() => board.moveCard({ slug: SLUG, card: 1, column: 'done' }, host));
    expect(columnKeyOf(1)).toBe('done');
    expect(lease(1)).toBeUndefined();
    await board.moveCard({ slug: SLUG, card: 1, column: 'verifying' }, host);
    await claim(1, 'verify', chris);
    expect((await release(1, chris, { resolution: 'done' }))['card']).toMatchObject({ claim: { held: false, release_reason: 'Card reached a terminal column.' } });
  });

  it('survives eight concurrent operations without waiting out a lock timeout', async () => {
    for (let i = 2; i <= 8; i++) await board.createCard({ slug: SLUG, title: `card ${i}` }, host);
    const agents: Agent[] = [];
    for (let i = 0; i < 8; i++) agents.push(await agent(`agent-${i}`, `/srv/wt-${i}`));
    const started = Date.now();
    const results = await Promise.all(
      agents.map((who, i) =>
        claim(i + 1, 'code', who).then((r) => who.as(() => board.moveCard({ slug: SLUG, card: i + 1, column: 'coding', role: 'code' }, host)).then(() => r)),
      ),
    );
    expect(results.every((r) => r['claimed'] === true)).toBe(true);
    expect(Date.now() - started).toBeLessThan(20_000);
  }, 60_000);

  it('keeps a todo id pointing at the same card, and leaves a card mid-pipeline alone on undone', async () => {
    const created = (await projects.createTodo(SLUG, { title: 'From the todo API', detail: 'x' }, host)) as { todo: { id: number } };
    const id = created.todo.id;
    await projects.setTodoDone(SLUG, id, true, host);
    expect(columnKeyOf(id)).toBe('done');
    expect((await projects.projectDetail(SLUG)).todos.find((todo) => todo.id === id)?.done).toBe(true);
    await board.moveCard({ slug: SLUG, card: 1, column: 'coding' }, host);
    await projects.setTodoDone(SLUG, 1, false, host);
    expect(columnKeyOf(1)).toBe('coding');
    await board.moveCard({ slug: SLUG, card: 1, column: 'done' }, host);
    await projects.setTodoDone(SLUG, 1, false, host);
    expect(columnKeyOf(1)).toBe('backlog');
  });

  it('refuses a caller without an agent identity on an evidence board', async () => {
    const slug = `${SLUG}-ev`;
    await wipe(slug);
    const now = new Date().toISOString();
    await exec(`INSERT INTO coord_projects (slug, roster_markdown, latest_event_seq, created_at, updated_at) VALUES ('${slug}', '', 0, '${now}', '${now}')`);
    await owner.sync();
    await board.service.provisionBoard(slug, 'evidence');
    expect((await refusal(board.createCard({ slug, title: 'Not like this' }, host))).boardCode).toBe('board_identity_required');
    const chris = await agent('chris', '/srv/a');
    const created = (await chris.as(() => board.createCard({ slug, title: 'Report' }, host))) as { card: { column: { key: string } } };
    expect(created.card.column.key).toBe('open');
    await wipe(slug);
  });

  it('keeps the todos of a project whose 1.0 board is not imported on the 1.0 tables', async () => {
    const slug = `${SLUG}-old`;
    await wipe(slug);
    const now = new Date().toISOString();
    await exec(`INSERT INTO coord_projects (slug, roster_markdown, latest_event_seq, created_at, updated_at) VALUES ('${slug}', '', 0, '${now}', '${now}')`);
    const pid = Number(rowsOf(await exec(`SELECT id FROM coord_projects WHERE slug = '${slug}'`))[0]!['id']);
    const boardId = randomUUID(), intake = randomUUID(), done = randomUUID();
    await exec(`INSERT INTO coord_project_boards (id, project_id, slug, title, next_card_number, created_at, updated_at) VALUES ('${boardId}', ${pid}, 'default', 'Board', 1, '${now}', '${now}')`);
    await exec(
      `INSERT INTO coord_project_board_columns (id, board_id, project_id, column_key, title, position, is_intake, is_terminal, is_blocked, created_at, updated_at)
       VALUES ('${intake}', '${boardId}', ${pid}, 'backlog', 'Backlog', 0, 1, 0, 0, '${now}', '${now}'),
              ('${done}', '${boardId}', ${pid}, 'done', 'Done', 1, 0, 1, 0, '${now}', '${now}')`,
    );
    await owner.sync();
    board = boardV1(owner.db);
    projects = new HostProjectsService(owner.db);
    const created = (await projects.createTodo(slug, { title: 'Old path', detail: 'kept' }, host)) as { todo: { id: number; done: boolean } };
    expect(created.todo).toMatchObject({ id: 1, done: false });
    await projects.setTodoDone(slug, 1, true, host);
    const [row] = rowsOf(await exec(`SELECT column_id, title FROM coord_project_cards WHERE project_id = ${pid} AND card_number = 1`));
    expect(row).toMatchObject({ column_id: done, title: 'Old path' });
    expect(owner.runtime.state.snapshot().table('boardBoards').by('projectId', pid)).toEqual([]);
    // The board tools wait for the import.
    expect((await refusal(Promise.resolve().then(() => board.listBoards({ slug }, host)))).boardCode).toBe('board_disabled');
    expect(await board.summaryFor(slug, host)).toMatchObject({ status: 'import_pending' });
    await wipe(slug);
  });
});
