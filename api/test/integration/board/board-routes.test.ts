/**
 * The console routes of the board (card #3 P5): one route per op tier, each
 * gated by its capability, an op of another tier unknown there, the module
 * switch answering `board_disabled`, and the state route with the usage
 * counter of the 1.0 tools. Over the production plugins and an owner in memory.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { coordProjects } from '../../../src/db/schema.js';
import { registerAdminBoardRoutes } from '../../../src/routes/admin/board/index.js';
import { buildAdminTestApp, type AdminTestApp } from '../../helpers/build-admin-app.js';

const SLUG = 'route-board';

describe('board console routes', () => {
  let t: AdminTestApp;
  let owner: string, viewer: string, trusted: string;

  const op = (tier: string, name: string, body: Record<string, unknown>, cookie = owner) =>
    t.app.inject({ method: 'POST', url: `/admin/board/op/${tier}/${name}`, headers: { cookie }, payload: body });
  const setBoard = (enabled: boolean) =>
    t.app.inject({ method: 'POST', url: '/admin/project-board/state', headers: { cookie: owner }, payload: { enabled } });

  beforeEach(async () => {
    t = await buildAdminTestApp();
    await registerAdminBoardRoutes(t.app, { db: t.db, env: t.env, keyring: t.app.keyring });
    const now = new Date().toISOString();
    t.add(coordProjects, { slug: SLUG, aboutJson: null, rosterMarkdown: '', latestEventSeq: 0, archivedAt: null, createdAt: now, updatedAt: now });
    owner = t.addSession(t.addUser());
    viewer = t.addSession(t.addUser({ username: 'viewer', accessLevel: 'viewer' }));
    trusted = t.addSession(t.addUser({ username: 'trusted', accessLevel: 'trusted_user' }));
  });

  it('answers board_disabled while the board is switched off, on every tier', async () => {
    for (const [tier, name] of [['read', 'board_get'], ['participate', 'board_card_create'], ['manage', 'board_exports_list']] as const) {
      const response = await op(tier, name, { slug: SLUG, title: 'x', request_id: randomUUID() });
      expect(response.statusCode, name).toBe(503);
      expect(response.json()).toMatchObject({ status: 'error', code: 'board_disabled' });
    }
  });

  it('switches the board on and reports its state with the 1.0 tool counter', async () => {
    const state = await setBoard(true);
    expect(state.statusCode).toBe(200);
    expect(state.json().data).toMatchObject({ enabled: true, boards: 0, cards: 0, claimed: 0, legacy_tool_use: {} });
    const read = await t.app.inject({ method: 'GET', url: '/admin/project-board/state', headers: { cookie: viewer } });
    expect(read.json().data).toMatchObject({ enabled: true });
    expect((await t.app.inject({ method: 'POST', url: '/admin/project-board/state', headers: { cookie: viewer }, payload: { enabled: false } })).statusCode).toBe(403);
  });

  it('serves each op only on its own tier route', async () => {
    await setBoard(true);
    // board_get is a read op: a project without a board gets its default board on first use.
    const board = await op('read', 'board_get', { slug: SLUG });
    expect(board.statusCode, board.body).toBe(200);
    expect(board.json().data).toMatchObject({ template: 'free', columns: expect.arrayContaining([expect.objectContaining({ key: 'backlog' })]) });
    for (const [tier, name] of [['read', 'board_card_create'], ['manage', 'board_card_create'], ['participate', 'board_get'], ['participate', 'board_exports_list']] as const) {
      const response = await op(tier, name, { slug: SLUG, title: 'x', request_id: randomUUID() });
      expect(response.statusCode, `${tier}/${name}`).toBe(404);
      expect(response.json()).toMatchObject({ status: 'error', code: 'unknown_board_op' });
    }
    expect((await op('read', 'no_such_op', {})).json()).toMatchObject({ code: 'unknown_board_op' });
  });

  it('gates the tiers by capability: read for viewers, participate for trusted users, manage for owners', async () => {
    await setBoard(true);
    expect((await op('read', 'board_get', { slug: SLUG }, viewer)).statusCode).toBe(200);
    expect((await op('participate', 'board_card_create', { slug: SLUG, title: 'Viewer', request_id: randomUUID() }, viewer)).statusCode).toBe(403);
    const created = await op('participate', 'board_card_create', { slug: SLUG, title: 'From a participant', request_id: randomUUID() }, trusted);
    expect(created.statusCode, created.body).toBe(200);
    expect(created.json().data).toMatchObject({ replayed: false, dry_run: false, result: { number: 1, title: 'From a participant', created_by: expect.stringMatching(/^admin:/) } });
    expect((await op('manage', 'board_exports_list', { slug: SLUG }, trusted)).statusCode).toBe(403);
    expect((await op('manage', 'board_exports_list', { slug: SLUG })).json().data).toMatchObject({ exports: [] });
  });

  it('creates an evidence board for a project without a board', async () => {
    await setBoard(true);
    const created = await op('manage', 'board_create', { slug: SLUG, template: 'evidence', request_id: randomUUID() });
    expect(created.statusCode, created.body).toBe(200);
    expect(created.json().data.result).toMatchObject({ template: 'evidence', board: { slug: 'default' } });
    expect((await op('read', 'board_get', { slug: SLUG })).json().data).toMatchObject({ template: 'evidence' });
  });

  it('checks a dry run without writing', async () => {
    await setBoard(true);
    await op('participate', 'board_card_create', { slug: SLUG, title: 'Once', request_id: randomUUID() });
    const dry = (await op('participate', 'board_card_create', { slug: SLUG, title: 'Not yet', dry_run: true })).json().data;
    expect(dry).toMatchObject({ dry_run: true, replayed: false, result: { number: 2 } });
    const listed = (await op('read', 'board_cards_search', { slug: SLUG })).json().data;
    expect(listed.cards.map((card: { title: string }) => card.title)).toEqual(['Once']);
  });

  it('refuses an export download that does not exist', async () => {
    await setBoard(true);
    const response = await t.app.inject({ method: 'GET', url: `/admin/board/exports/${randomUUID()}/download`, headers: { cookie: owner } });
    expect(response.statusCode).toBe(404);
    expect((await t.app.inject({ method: 'GET', url: `/admin/board/exports/${randomUUID()}/download`, headers: { cookie: viewer } })).statusCode).toBe(403);
  });
});
