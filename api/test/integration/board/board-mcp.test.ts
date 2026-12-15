/**
 * The board tools (card #3 P5) through the production MCP route: `/mcp` with
 * the native principal headers the cxx broker forwards, real host keys and
 * `X-Engine`, over the real owner with its persisted command receipts. One
 * handler set serves all four engines; the round trip is the parity proof.
 * Also: the listing gate, the identity rule, replay, the module switch, the
 * `BOARD-QUESTION/1` notice, the WebSocket events, the 1.0 tool counter and
 * the `board://` resources.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import mysql from 'mysql2/promise';
import { drizzle } from 'drizzle-orm/mysql2';
import { and, eq, inArray } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as schema from '../../../src/db/schema.js';
import { createOwnedControlPlane } from '../../../src/control-plane/bootstrap.js';
import { registerMcpRoutes } from '../../../src/routes/mcp/index.js';
import { registerAgentMessagingRoutes } from '../../../src/routes/agent-messaging/index.js';
import { AgentMessagingService } from '../../../src/services/agent-messaging.js';
import { SettingsService } from '../../../src/services/settings.js';
import { PROJECT_BOARD_ENABLED_FLAG } from '../../../src/services/board/module.js';
import { PROJECTS_ENABLED_FLAG } from '../../../src/services/managed-coco-skill.js';
import { registerBoardQuestionNotices } from '../../../src/services/board/notices.js';
import { registerBoardEvents } from '../../../src/services/board/events.js';
import { closeSharedLegacyToolUse, LEGACY_TOOL_USE_KEY } from '../../../src/services/board/compat/usage.js';
import { wsPublisher } from '../../../src/ws/publisher.js';
import { ProjectsService } from '../../../src/services/projects.js';
import { hydrateOwnerState } from '../../../src/control-plane/state/hydrate.js';
import { decrypt } from '../../../src/security/secret-box.js';
import type { Engine } from '../../../src/util/engine.js';
import type { Database } from '../../../src/db/client.js';
import { buildAppWithDb } from '../../helpers/build-app.js';
import { connectNative } from '../../helpers/native-session.js';
import { markPersistentHost } from '../../helpers/persistent-host.js';
import { readDbConfig } from '../../helpers/test-db.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';

const config = readDbConfig();
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- tool results are read field by field
type Result = Record<string, any>;
interface Client {
  engine: Engine;
  host: schema.Host;
  apiKey: string;
  session: string;
  token: string;
  address: string;
}

const BOARD_TOOLS = [
  'board_get', 'board_rules', 'board_members_list', 'board_cards_search', 'board_cards_get', 'board_changes_since',
  'board_card_create', 'board_card_update', 'board_card_transition', 'board_card_reorder', 'board_evidence_add',
  'board_claim_acquire', 'board_claim_renew', 'board_claim_release', 'board_claim_takeover', 'board_comment_add',
  'board_comment_edit', 'questions_list', 'inbox_get', 'question_ask', 'question_reply', 'question_followup',
  'question_close', 'question_message_edit', 'inbox_record_handling', 'inbox_answer_decision',
];
const LEGACY_TOOLS = ['project_board_list', 'project_card_create', 'project_card_claim', 'project_card_move', 'project_card_release', 'project_card_update', 'project_card_get'];
const rid = () => `req-${randomUUID()}`;

describe.skipIf(!config)('board tools over /mcp with native principals (MySQL)', { timeout: 180_000 }, () => {
  let pool: mysql.Pool;
  let db: Database;
  let plane: Awaited<ReturnType<typeof createOwnedControlPlane>>;
  let app: FastifyInstance;
  let bus: AgentMessagingService;
  let stopNotices: () => void;
  let stopEvents: () => void;
  const prefix = `ztest-boardmcp-${randomUUID().slice(0, 8)}`;
  const slug = prefix;
  let projectId = 0;
  const hosts: Array<{ row: schema.Host; apiKey: string }> = [];
  const clients: Client[] = [];
  const env = loadTestEnv();
  const keyring = testKeyring();
  const published: Array<{ type: string; payload: Result }> = [];

  async function register(index: number): Promise<Client> {
    const { row: host, apiKey } = hosts[index]!;
    const engine = host.engines as Engine;
    const session = randomUUID(), token = randomBytes(32).toString('base64url');
    const out = await bus.registerSession(host, {
      engine, username: 'root', cwd: '/tmp/board', invocationKind: 'interactive', sessionId: session, bridgeToken: token, upstreamSessionId: randomUUID(),
      resumed: false, adapterProtocol: 'board-test-v1', adapterCapabilities: { execution_contract_version: 2 },
    });
    await connectNative(plane, session);
    return { engine, host, apiKey, session, token, address: (out.address as { id: string }).id };
  }

  async function rpc(client: Client, method: string, params: Result = {}, native = true) {
    const response = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        'content-type': 'application/json',
        'x-api-key': client.apiKey,
        'x-engine': client.engine,
        ...(native ? { 'x-agent-session-id': client.session, 'x-agent-bridge-token': client.token } : {}),
      },
      payload: { jsonrpc: '2.0', id: randomUUID(), method, params },
    });
    expect(response.statusCode, response.payload).toBe(200);
    return response.json() as Result;
  }
  async function call(client: Client, name: string, args: Result, native = true): Promise<Result> {
    const payload = await rpc(client, 'tools/call', { name, arguments: args }, native);
    expect(payload.error, JSON.stringify(payload.error)).toBeUndefined();
    const result = payload.result as { isError?: boolean; content: { text: string }[] };
    const body = JSON.parse(result.content[0]!.text) as Result;
    return result.isError ? { refused: body.error } : body;
  }
  const refused = async (client: Client, name: string, args: Result, code: string, native = true) => {
    const out = await call(client, name, args, native);
    expect(out.refused?.code, JSON.stringify(out)).toBe(code);
    return out.refused as Result;
  };
  const listed = async (client: Client) => ((await rpc(client, 'tools/list')).result.tools as { name: string }[]).map((tool) => tool.name);
  const setFlag = (name: string, on: boolean) => new SettingsService(db).setFlag(name, on, { publish: false });

  beforeAll(async () => {
    pool = mysql.createPool({ ...config!, connectionLimit: 6 });
    db = drizzle(pool, { schema, mode: 'default' }) as unknown as Database;
    const now = new Date().toISOString();
    for (const [index, engine] of (['codex', 'claude', 'grok', 'kimi'] as const).entries()) {
      const apiKey = randomBytes(32).toString('hex');
      const hash = createHash('sha256').update(apiKey).digest('hex');
      const fqdn = `${prefix}-${index}.example`;
      await db.insert(schema.hosts).values({
        fqdn, apiKey: hash, apiKeyHash: hash, status: 'active', secure: 1, engines: engine,
        wrapperVersion: '1.0.0', claudeWrapperVersion: '1.0.0', grokWrapperVersion: '1.0.0', kimiWrapperVersion: '1.0.0', createdAt: now, updatedAt: now,
      });
      const [row] = await db.select().from(schema.hosts).where(eq(schema.hosts.fqdn, fqdn));
      await markPersistentHost(db, row!.id);
      hosts.push({ row: row!, apiKey });
    }
    const [project] = await db.insert(schema.coordProjects).values({ slug, aboutJson: {}, rosterMarkdown: '', latestEventSeq: 0, createdAt: now, updatedAt: now }).$returningId();
    projectId = Number(project!.id);
    plane = await createOwnedControlPlane({ pool, handle: db, env: { ...env, DB_DATABASE: String(config!.database) }, keyring, error(err) { throw err; } });
    for (const host of hosts) host.row = plane.runtime.state.snapshot().hosts.get(host.row.id)! as unknown as schema.Host;
    bus = new AgentMessagingService(db, env, keyring);
    await bus.setEnabled(true);
    for (let index = 0; index < hosts.length; index++) clients.push(await register(index));
    app = await buildAppWithDb(db, { env, keyring });
    const ctx = { db, env: env as never, keyring };
    await registerAgentMessagingRoutes(app, ctx);
    await registerMcpRoutes(app, ctx);
    stopNotices = registerBoardQuestionNotices(keyring);
    stopEvents = registerBoardEvents(plane.runtime);
    wsPublisher.subscribe((event) => {
      if (event.type.startsWith('board.')) published.push({ type: event.type, payload: event.payload as Result });
    });
    await setFlag(PROJECTS_ENABLED_FLAG, true);
  });

  afterAll(async () => {
    stopNotices?.();
    stopEvents?.();
    await closeSharedLegacyToolUse();
    await app?.close();
    await plane?.close();
    const ids = hosts.map((host) => host.row.id);
    const boards = (await db.select({ id: schema.boardBoards.id }).from(schema.boardBoards).where(eq(schema.boardBoards.projectId, projectId))).map((row) => row.id);
    if (boards.length)
      for (const table of [schema.boardLeases, schema.boardCards, schema.boardColumns, schema.boardComments, schema.boardEvidence, schema.boardLabels])
        await db.delete(table).where(inArray(table.boardId, boards));
    const questions = (await db.select({ id: schema.boardQuestions.id }).from(schema.boardQuestions).where(eq(schema.boardQuestions.projectId, projectId))).map((row) => row.id);
    if (questions.length) {
      await db.delete(schema.boardQuestionMessages).where(inArray(schema.boardQuestionMessages.questionId, questions));
      await db.delete(schema.boardQuestionRecipients).where(inArray(schema.boardQuestionRecipients.questionId, questions));
    }
    for (const table of [schema.boardQuestions, schema.boardCardDeps, schema.boardBoards, schema.coordProjectEvents])
      await db.delete(table).where(eq(table.projectId, projectId));
    await db.delete(schema.coordProjects).where(eq(schema.coordProjects.id, projectId));
    if (ids.length) {
      const [addresses] = await pool.query<mysql.RowDataPacket[]>('SELECT id FROM agent_bus_addresses WHERE host_id IN (?)', [ids]);
      const principals = addresses.map((row) => `agent:${row.id as string}`);
      if (principals.length) await pool.query('DELETE FROM control_plane_command_receipts WHERE principal IN (?)', [principals]);
      await pool.query('DELETE FROM agent_bus_messages WHERE target_address_id IN (SELECT id FROM agent_bus_addresses WHERE host_id IN (?))', [ids]);
      await pool.query('DELETE FROM agent_name_leases WHERE address_id IN (SELECT id FROM agent_bus_addresses WHERE host_id IN (?))', [ids]);
      await pool.query('DELETE FROM agent_sessions WHERE host_id IN (?)', [ids]);
      await pool.query('DELETE FROM agent_bus_addresses WHERE host_id IN (?)', [ids]);
      await pool.query('DELETE FROM host_daemons WHERE host_id IN (?)', [ids]);
      await pool.query('DELETE FROM hosts WHERE id IN (?)', [ids]);
    }
    await pool.query('DELETE FROM versions WHERE name IN (?)', [[PROJECT_BOARD_ENABLED_FLAG, LEGACY_TOOL_USE_KEY]]);
    await pool.query("UPDATE versions SET version = '0' WHERE name = 'agent_messaging_enabled'");
    await pool.end();
  });

  it('lists the board tools only while the board and the projects module are on; the 1.0 tools always', async () => {
    const codex = clients[0]!;
    await setFlag(PROJECT_BOARD_ENABLED_FLAG, false);
    const off = await listed(codex);
    expect(off.filter((name) => BOARD_TOOLS.includes(name))).toEqual([]);
    expect(LEGACY_TOOLS.every((name) => off.includes(name))).toBe(true);
    expect(await call(codex, 'board_get', { slug })).toMatchObject({ status: 'disabled' });
    await refused(codex, 'board_cards_search', { slug }, 'board_disabled');
    expect(await call(codex, 'project_board_list', {})).toMatchObject({ status: 'disabled', boards: [] });
    await refused(codex, 'project_card_create', { slug, title: 'x' }, 'project_board_disabled');
    await setFlag(PROJECT_BOARD_ENABLED_FLAG, true);
    await setFlag(PROJECTS_ENABLED_FLAG, false);
    expect((await listed(codex)).filter((name) => BOARD_TOOLS.includes(name))).toEqual([]);
    await setFlag(PROJECTS_ENABLED_FLAG, true);
    expect((await listed(codex)).filter((name) => BOARD_TOOLS.includes(name))).toEqual(BOARD_TOOLS);
  });

  it('needs an agent identity for writes and only the host for reads', async () => {
    const codex = clients[0]!;
    const out = await refused(codex, 'board_card_create', { slug, title: 'Anonymous', request_id: rid() }, 'board_identity_required', false);
    expect(out.field_errors[0]).toMatchObject({ field: 'principal', reason: 'required', next_step: expect.stringContaining('cxx') });
    expect(await call(codex, 'board_get', { slug }, false)).toMatchObject({ status: 'available', template: 'free' });
  });

  it('serves one identical round trip on Codex, Claude, Grok and Kimi', async () => {
    const shapes: string[] = [];
    for (const client of clients) {
      const created = await call(client, 'board_card_create', { slug, title: `From ${client.engine}`, request_id: rid() });
      expect(created).toMatchObject({ replayed: false, dry_run: false, result: { revision: 1, created_by: `agent:${client.address}` } });
      const lease = await call(client, 'board_claim_acquire', { slug, card: created.result.number, request_id: rid() });
      expect(lease.result).toMatchObject({ generation: 1, connection_bound: true, holder_id: `agent:${client.address}` });
      const moved = await call(client, 'board_card_transition', {
        slug, card: created.result.number, expected_revision: 1, lease: { lease_id: lease.result.lease_id, generation: 1 }, to: 'planning', request_id: rid(),
      });
      expect(moved.result).toMatchObject({ column: 'planning', revision: 2 });
      await call(client, 'board_claim_release', { slug, card: created.result.number, lease: { lease_id: lease.result.lease_id, generation: 1 }, request_id: rid() });
      const read = await call(client, 'board_cards_get', { slug, cards: [created.result.number], include: ['history'] });
      expect(read.cards[0]).toMatchObject({ column: 'planning', lease: null });
      shapes.push(JSON.stringify(Object.keys(created.result).sort()) + JSON.stringify(Object.keys(read.cards[0]).sort()));
    }
    expect(new Set(shapes).size).toBe(1);
  });

  it('replays a write with the same request id, refuses it with another payload, and leaves a dry run without trace', async () => {
    const codex = clients[0]!;
    const request_id = rid();
    const first = await call(codex, 'board_card_create', { slug, title: 'Once', request_id });
    const again = await call(codex, 'board_card_create', { slug, title: 'Once', request_id });
    expect(again).toMatchObject({ replayed: true, result: { id: first.result.id } });
    await refused(codex, 'board_card_create', { slug, title: 'Twice', request_id }, 'command_id_conflict');
    const before = plane.runtime.state.snapshot().table('boardCards').by('projectId', projectId).length;
    expect(await call(codex, 'board_card_create', { slug, title: 'Not yet', dry_run: true, request_id: rid() })).toMatchObject({ dry_run: true, planned_events: [expect.objectContaining({ type: 'card.created' })] });
    expect(plane.runtime.state.snapshot().table('boardCards').by('projectId', projectId).length).toBe(before);
  });

  it('refuses arguments outside the strict schema', async () => {
    const payload = await rpc(clients[0]!, 'tools/call', { name: 'board_get', arguments: { slug, extra: 1 } });
    expect(payload.result.isError).toBe(true);
    expect(payload.result.content[0].text).toMatch(/extra|additional/i);
  });

  it('notifies the asked agent with BOARD-QUESTION/1 and publishes the question and inbox events', async () => {
    const [codex, claude] = clients as [Client, Client];
    const card = await call(codex, 'board_card_create', { slug, title: 'Needs an answer', request_id: rid() });
    published.length = 0;
    const asked = await call(codex, 'question_ask', {
      slug, card: card.result.number, body: 'Which port does the new listener use?', recipient_ids: [`agent:${claude.address}`], request_id: rid(),
    });
    const questionId = asked.result.question_id ?? asked.result.id;
    expect(typeof questionId).toBe('string');
    const messages = await db
      .select()
      .from(schema.agentBusMessages)
      .where(and(eq(schema.agentBusMessages.targetSessionId, claude.session), eq(schema.agentBusMessages.kind, 'presence_notice')));
    const notices = messages.map((row) => decrypt(row.contentEnc, keyring)).filter((text) => text.startsWith('BOARD-QUESTION/1\n'));
    expect(notices).toHaveLength(1);
    const body = JSON.parse(notices[0]!.slice(notices[0]!.lastIndexOf('\n') + 1)) as Result;
    expect(body).toMatchObject({ change: 'asked', question_id: questionId, project: slug, card: card.result.number, summary: 'Which port does the new listener use?' });
    expect(messages.find((row) => decrypt(row.contentEnc, keyring).startsWith('BOARD-QUESTION/1'))).toMatchObject({ deliveryClass: 'coordination' });
    expect(published.map((event) => event.type)).toEqual(expect.arrayContaining(['board.card.changed', 'board.question.changed', 'board.inbox.changed']));
    expect(published.find((event) => event.type === 'board.question.changed')!.payload).toMatchObject({ project: slug, question_id: questionId, recipient_ids: [`agent:${claude.address}`] });
    expect(published.find((event) => event.type === 'board.inbox.changed')!.payload.principal_ids).toEqual(
      [`agent:${claude.address}`, `agent:${codex.address}`].sort(),
    );
    // The answer goes back to the asker as progress.
    await call(claude, 'question_reply', { question_id: questionId, body: '8443', request_id: rid() });
    const back = await db.select().from(schema.agentBusMessages).where(eq(schema.agentBusMessages.targetSessionId, codex.session));
    const answered = back.filter((row) => decrypt(row.contentEnc, keyring).startsWith('BOARD-QUESTION/1'));
    expect(answered.map((row) => row.deliveryClass)).toContain('progress');
  });

  it('checks a question to an agent in a dry run without writing or notifying', async () => {
    const [codex, claude] = clients as [Client, Client];
    const before = await db.select().from(schema.agentBusMessages).where(eq(schema.agentBusMessages.targetSessionId, claude.session));
    const questions = plane.runtime.state.snapshot().table('boardQuestions').by('projectId', projectId).length;
    const dry = await call(codex, 'question_ask', {
      slug, body: 'Dry run question', recipient_ids: [`agent:${claude.address}`], request_id: rid(), dry_run: true,
    });
    expect(dry).toMatchObject({ dry_run: true, planned_events: [expect.objectContaining({ type: 'question.created' })] });
    expect(plane.runtime.state.snapshot().table('boardQuestions').by('projectId', projectId)).toHaveLength(questions);
    expect(await db.select().from(schema.agentBusMessages).where(eq(schema.agentBusMessages.targetSessionId, claude.session))).toHaveLength(before.length);
  });

  it('deletes every board row with its project, and the owner still hydrates', async () => {
    const [codex, claude] = clients as [Client, Client];
    const other = `${prefix}-gone`;
    await new ProjectsService(db).create({ slug: other });
    const card = await call(codex, 'board_card_create', { slug: other, title: 'Doomed', request_id: rid() });
    if (card.refused) return expect.fail(JSON.stringify(card.refused));
    await call(codex, 'board_claim_acquire', { slug: other, card: 1, request_id: rid() });
    const asked = await call(codex, 'question_ask', { slug: other, card: 1, body: 'Still needed?', recipient_ids: [`agent:${claude.address}`], request_id: rid() });
    await call(claude, 'question_reply', { question_id: asked.result.question_id ?? asked.result.id, body: 'No', request_id: rid() });
    const view = plane.runtime.state.snapshot();
    const pid = view.table('coordProjects').by('slug', other)[0]!.id;
    const boardIds = view.table('boardBoards').by('projectId', pid).map((row) => row.id);
    expect(boardIds).toHaveLength(1);
    await new ProjectsService(db).deleteBySlug(other);
    const after = plane.runtime.state.snapshot();
    for (const table of ['boardBoards', 'boardCards', 'boardColumns', 'boardQuestions', 'boardCardDeps'] as const)
      expect(after.table(table).by('projectId', pid), table).toEqual([]);
    expect(after.table('boardLeases').by('boardId', boardIds[0]!)).toEqual([]);
    for (const table of [schema.boardCards, schema.boardColumns, schema.boardLeases])
      expect(await db.select().from(table).where(eq(table.boardId, boardIds[0]!))).toEqual([]);
    expect(await db.select().from(schema.boardQuestions).where(eq(schema.boardQuestions.projectId, pid))).toEqual([]);
    expect(await db.select().from(schema.boardBoards).where(eq(schema.boardBoards.projectId, pid))).toEqual([]);
    await expect(hydrateOwnerState(db, { epoch: randomUUID(), sequence: 0n }, { keyring })).resolves.toBeDefined();
  });

  it('counts the 1.0 tool calls and reads the board resources', async () => {
    const codex = clients[0]!;
    await call(codex, 'project_board_list', {});
    await call(codex, 'project_board_list', { slug });
    await closeSharedLegacyToolUse();
    const [row] = await db.select().from(schema.versions).where(eq(schema.versions.name, LEGACY_TOOL_USE_KEY));
    expect(JSON.parse(row!.version)).toMatchObject({ project_board_list: { count: expect.any(Number), last_host_id: codex.host.id } });
    expect(JSON.parse(row!.version).project_board_list.count).toBeGreaterThanOrEqual(2);
    const resource = await rpc(codex, 'resources/read', { uri: `board://${slug}` });
    expect(JSON.parse(resource.result.contents[0].text)).toMatchObject({ template: 'free', board: { slug: 'default' } });
    const inbox = await rpc(codex, 'resources/read', { uri: 'inbox://me' });
    expect(JSON.parse(inbox.result.contents[0].text)).toHaveProperty('counts');
  });
});
