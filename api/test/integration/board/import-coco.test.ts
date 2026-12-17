import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, stat, utimes, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { and, eq, inArray, sql } from 'drizzle-orm';
import * as schema from '../../../src/db/schema.js';
import type { Database } from '../../../src/db/client.js';
import { getTestDb } from '../../helpers/test-db.js';
import { agentActor, boardOwner, managerActor, rid, type BoardOwner } from '../../helpers/board-owner.js';
import { mutateOwnerState } from '../../../src/control-plane/state/runtime.js';
import { stageUpdate } from '../../../src/control-plane/state/rows.js';
import { stageInsert } from '../../../src/services/board/model.js';
import { trackBoardLeases } from '../../../src/control-plane/state/board-leases.js';
import { cardHistory } from '../../../src/services/board/feed.js';
import { BoardError } from '../../../src/services/board/errors.js';
import { BoardService } from '../../../src/services/board/index.js';
import {
  COCO_SOURCE,
  pendingCocoImports,
  recordCocoImportFailure,
  type CocoImportReport,
} from '../../../src/services/board/import-coco.js';
import { EXPORT_DIR, expireExport, exportFile, sweepOrphanExports } from '../../../src/services/board/export.js';
import { OWNED_TABLE_NAMES } from '../../../src/control-plane/state/catalog.js';

const handle = await getTestDb();
const T0 = '2026-11-01T08:00:00.000Z';
const SOFTWARE = ['backlog', 'planning', 'coding', 'review', 'verifying', 'done', 'blocked'];
const MIGRATION = ['backlog', 'discovery', 'plan', 'cutover', 'verify', 'done', 'blocked'];

interface OldCardSeed {
  number: number;
  lane: string;
  title?: string;
  detail?: string;
  priority?: number;
  labels?: string[] | null;
  blockedReason?: string | null;
  dueAt?: string | null;
  archived?: boolean;
  claim?: 'live' | 'uncertain' | 'released';
  session?: { id: string; instance: string } | null;
  enteredAt?: string;
}

interface Seeded {
  projectId: number;
  slug: string;
  boardId: string;
  columns: Record<string, string>;
  cards: Record<number, string>;
}

/** A 1.0 board in the old tables, synthetic content only. */
async function seedOldBoard(
  db: Database,
  options: { slug?: string; keys?: string[]; cards: OldCardSeed[]; deps?: [number, number][]; nextCardNumber?: number },
): Promise<Seeded> {
  const slug = options.slug ?? `coco-${randomUUID().slice(0, 8)}`;
  const [project] = await db.insert(schema.coordProjects).values({ slug, latestEventSeq: 0, createdAt: T0, updatedAt: T0 });
  const projectId = Number(project.insertId);
  const boardId = randomUUID();
  const maxNumber = Math.max(0, ...options.cards.map((card) => card.number));
  await db.insert(schema.coordProjectBoards).values({
    id: boardId,
    projectId,
    slug: 'default',
    title: 'Fixture board',
    nextCardNumber: options.nextCardNumber ?? maxNumber + 1,
    createdAt: T0,
    updatedAt: T0,
  });
  const keys = options.keys ?? SOFTWARE;
  const columns: Record<string, string> = Object.fromEntries(keys.map((key) => [key, randomUUID()]));
  await db.insert(schema.coordProjectBoardColumns).values(
    keys.map((key, position) => ({
      id: columns[key]!,
      boardId,
      projectId,
      columnKey: key,
      title: key[0]!.toUpperCase() + key.slice(1),
      position,
      wipLimit: null,
      allowedRoles: key === 'coding' ? ['code'] : null,
      defaultNextColumnId: position < keys.length - 2 ? columns[keys[position + 1]!]! : null,
      isIntake: key === 'backlog' ? 1 : 0,
      isTerminal: key === 'done' ? 1 : 0,
      isBlocked: key === 'blocked' ? 1 : 0,
      createdAt: T0,
      updatedAt: T0,
    })),
  );
  const cards: Record<number, string> = {};
  for (const card of options.cards) {
    const id = randomUUID();
    cards[card.number] = id;
    const claimed = card.claim !== undefined;
    await db.insert(schema.coordProjectCards).values({
      id,
      projectId,
      boardId,
      columnId: columns[card.lane]!,
      cardNumber: card.number,
      title: card.title ?? `Synthetic card ${card.number}`,
      detail: card.detail ?? `Synthetic detail ${card.number}`,
      labels: card.labels === undefined ? null : card.labels,
      priority: card.priority ?? 0,
      blockedReason: card.blockedReason ?? null,
      dueAt: card.dueAt ?? null,
      createdByHostId: 7,
      claimRole: claimed ? 'code' : null,
      claimedByHostId: claimed ? 7 : null,
      claimedByUsername: claimed ? 'fixture' : null,
      claimedWorktreePath: claimed ? '/work/fixture' : null,
      claimSessionId: claimed ? (card.session?.id ?? randomUUID()) : null,
      claimBindingGeneration: claimed ? 1 : null,
      claimNativeInstanceId: claimed ? (card.session?.instance ?? randomUUID()) : null,
      claimUncertaintyReason: card.claim === 'uncertain' ? 'connection_lost' : null,
      claimedAt: claimed ? T0 : null,
      claimReleasedAt: card.claim === 'released' ? T0 : null,
      claimReleaseReason: card.claim === 'released' ? 'done' : null,
      enteredColumnAt: card.enteredAt ?? T0,
      archivedAt: card.archived ? T0 : null,
      createdAt: T0,
      updatedAt: T0,
    });
  }
  for (const [from, to] of options.deps ?? [])
    await db.insert(schema.coordProjectCardDeps).values({ id: randomUUID(), projectId, cardId: cards[from]!, dependsOnCardId: cards[to]!, createdAt: T0 });
  return { projectId, slug, boardId, columns, cards };
}

/** An agent session with an address, as Agent Messaging leaves it. */
async function seedAgentSession(db: Database) {
  const address = randomUUID(),
    session = randomUUID(),
    instance = randomUUID();
  await db.insert(schema.agentBusAddresses).values({
    id: address,
    address: `fixture-${address.slice(0, 8)}`,
    hostId: 7,
    engine: 'codex',
    username: 'fixture',
    cwd: '/work/fixture',
    cwdHash: createHash('sha256').update(address).digest('hex'),
    lastSeenAt: T0,
    createdAt: T0,
    updatedAt: T0,
  });
  await db.insert(schema.agentSessions).values({
    id: session,
    hostId: 7,
    username: 'fixture',
    cwd: '/work/fixture',
    engine: 'codex',
    invocationKind: 'interactive',
    status: 'active',
    hostAuthFingerprint: 'a'.repeat(64),
    bridgeTokenHash: 'b'.repeat(64),
    bindingGeneration: 1,
    bridgeExpiresAt: '2027-01-01T00:00:00.000Z',
    startedAt: T0,
    heartbeatAt: T0,
    createdAt: T0,
    updatedAt: T0,
    agentBusAddressId: address,
  });
  return { address, session, instance };
}

async function dropSeeded(db: Database, projectIds: number[], extra: { sessions?: string[]; addresses?: string[] } = {}) {
  if (!projectIds.length) return;
  const boards = await db.select({ id: schema.boardBoards.id }).from(schema.boardBoards).where(inArray(schema.boardBoards.projectId, projectIds));
  const boardIds = boards.map((row) => row.id);
  if (boardIds.length)
    for (const table of [schema.boardColumns, schema.boardCards, schema.boardCardDeps, schema.boardLabels, schema.boardLeases, schema.boardEvidence, schema.boardComments])
      await db.delete(table).where(inArray(sql`board_id`, boardIds));
  for (const table of [
    schema.boardBoards,
    schema.boardImports,
    schema.boardExports,
    schema.coordProjectBoards,
    schema.coordProjectBoardColumns,
    schema.coordProjectCards,
    schema.coordProjectCardDeps,
    schema.coordProjectEvents,
    schema.coordProjectChangelog,
  ])
    await db.delete(table).where(inArray(sql`project_id`, projectIds));
  await db.delete(schema.coordProjects).where(inArray(schema.coordProjects.id, projectIds));
  if (extra.sessions?.length) await db.delete(schema.agentSessions).where(inArray(schema.agentSessions.id, extra.sessions));
  if (extra.addresses?.length) await db.delete(schema.agentBusAddresses).where(inArray(schema.agentBusAddresses.id, extra.addresses));
}

const execute = async (owner: BoardOwner, slug: string, dry = false) =>
  (await owner.service.write('board_import_execute', managerActor, { request_id: rid(), slug, ...(dry ? { dry_run: true } : {}) })).result as unknown as CocoImportReport & {
    import_id: string;
  };

const boardFootprint = (owner: BoardOwner, projectId: number) => {
  const state = owner.runtime.state.snapshot();
  return {
    seq: state.table('coordProjects').get(projectId)!.latestEventSeq,
    receipts: owner.receipts.size,
    rows: OWNED_TABLE_NAMES.filter((name) => name.startsWith('board')).map((name) => state.table(name)),
  };
};

/** Waits until the owner's asynchronous deadline commands have published. */
async function until(check: () => boolean, label: string) {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function oldCommand(owner: BoardOwner, prepare: Parameters<typeof mutateOwnerState>[1]['prepare']) {
  await mutateOwnerState(owner.runtime, { kind: 'test.old_board', payload: { at: randomUUID() }, prepare });
}

describe.skipIf(!handle)('CoCo import (coco_v1)', () => {
  // A skipped describe still runs its body to collect tests: no handle without a database.
  const db = handle?.db as NonNullable<typeof handle>['db'];
  let owner: BoardOwner;
  let seeded: Seeded;
  let agent: Awaited<ReturnType<typeof seedAgentSession>>;
  let live: { detach(): void } | undefined;
  let stopTracker: (() => void) | undefined;
  let changelogId: number;
  let boot: Awaited<ReturnType<BoardService['start']>>;

  beforeAll(async () => {
    agent = await seedAgentSession(db);
    seeded = await seedOldBoard(db, {
      cards: [
        { number: 1, lane: 'backlog', labels: ['ops', 'dns'] },
        { number: 2, lane: 'coding', priority: 90, claim: 'live', session: { id: agent.session, instance: agent.instance } },
        { number: 3, lane: 'review', claim: 'uncertain' },
        { number: 4, lane: 'done', archived: true },
        { number: 5, lane: 'blocked', blockedReason: 'Waiting on a decision', dueAt: '2026-12-31T12:00:00.000Z' },
        { number: 6, lane: 'coding', priority: 10, claim: 'released', enteredAt: '2026-11-02T08:00:00.000Z' },
        { number: 9, lane: 'coding', priority: -1 },
      ],
      deps: [[5, 1]],
    });
    const [changelog] = await db.insert(schema.coordProjectChangelog).values({
      projectId: seeded.projectId,
      title: 'Synthetic change',
      body: 'Synthetic body',
      cardId: seeded.cards[2]!,
      createdAt: T0,
      updatedAt: T0,
    } as never);
    changelogId = Number(changelog.insertId);
    await db.insert(schema.coordProjectEvents).values({
      projectId: seeded.projectId,
      seq: 1,
      eventType: 'card',
      action: 'create',
      entityType: 'card',
      entityId: seeded.cards[2]!,
      cardId: seeded.cards[2]!,
      payloadJson: { card_number: 2 },
      sourceHostId: 7,
      createdAt: T0,
    } as never);
    await db.update(schema.coordProjects).set({ latestEventSeq: 1 }).where(eq(schema.coordProjects.id, seeded.projectId));
    owner = await boardOwner(db);
    live = owner.presence.attach({
      connectionId: randomUUID(),
      hostId: 7,
      username: 'fixture',
      scope: { topic: 'session', session_id: agent.session, binding_generation: 1, native_instance_id: agent.instance },
    });
  });
  afterAll(async () => {
    stopTracker?.();
    await boot?.close();
    live?.detach();
    owner?.close();
    if (seeded) await dropSeeded(db, [seeded.projectId], { sessions: [agent.session], addresses: [agent.address] });
  });

  it('previews without writing anything', async () => {
    const before = boardFootprint(owner, seeded.projectId);
    const preview = (await owner.service.read('board_import_preview', managerActor, { slug: seeded.slug })) as unknown as CocoImportReport & {
      dry_run: boolean;
    };
    expect(preview.dry_run).toBe(true);
    expect(preview.counts).toMatchObject({ boards_created: 1, columns_created: 7, cards_created: 7, deps_created: 1, leases_created: 2 });
    const dry = await execute(owner, seeded.slug, true);
    expect(dry.counts).toEqual(preview.counts);
    const after = boardFootprint(owner, seeded.projectId);
    expect([after.seq, after.receipts]).toEqual([before.seq, before.receipts]);
    after.rows.forEach((view, index) => expect(view).toBe(before.rows[index]));
    expect(await db.select().from(schema.boardImports).where(eq(schema.boardImports.projectId, seeded.projectId))).toEqual([]);
    expect(pendingCocoImports(owner.runtime.state.snapshot()).map((project) => project.id)).toContain(seeded.projectId);
  });

  it('imports on boot with ids, numbers, lanes and one board event', async () => {
    boot = await owner.service.start({ error: (error) => { throw error; } });
    const mine = boot.imports.find((outcome) => outcome.project.id === seeded.projectId)!;
    expect(mine.ok).toBe(true);
    expect(mine.report!.counts).toMatchObject({ boards_created: 1, columns_created: 7, cards_created: 7, cards_updated: 0, conflicts: 0 });
    const state = owner.runtime.state.snapshot();
    const board = state.table('boardBoards').get(seeded.boardId)!;
    expect(board).toMatchObject({ template: 'free', preset: 'software', sourceKind: COCO_SOURCE, sourceId: seeded.boardId, nextCardNumber: 10 });
    for (const key of SOFTWARE) expect(state.table('boardColumns').get(seeded.columns[key]!)?.columnKey).toBe(key);
    expect(state.table('boardColumns').get(seeded.columns.backlog!)).toMatchObject({ kind: 'intake', defaultNextColumnId: seeded.columns.planning });
    expect(state.table('boardColumns').get(seeded.columns.done!)?.kind).toBe('terminal');
    for (const [number, id] of Object.entries(seeded.cards)) {
      const card = state.table('boardCards').get(id)!;
      expect(card).toMatchObject({ number: Number(number), sourceId: id, sourceNumber: Number(number), revision: 1, importedRevision: 1 });
    }
    expect(state.table('boardCards').get(seeded.cards[1]!)).toMatchObject({ labels: ['ops', 'dns'], prio: 'normal', createdById: 'legacy:host:7' });
    // The 1.0 integer only ordered a lane: every imported card is normal, ordered by it instead.
    for (const id of Object.values(seeded.cards)) expect(state.table('boardCards').get(id)?.prio).toBe('normal');
    expect(state.table('boardCards').get(seeded.cards[4]!)).toMatchObject({ archiveKind: 'legacy', archivedAt: T0 });
    expect(state.table('boardCards').get(seeded.cards[5]!)).toMatchObject({ blockedReason: 'Waiting on a decision', dueAt: '2026-12-31T12:00:00.000Z' });
    // The 1.0 lane order survives: higher priority first.
    const [two, six, nine] = [2, 6, 9].map((n) => state.table('boardCards').get(seeded.cards[n]!)!.position);
    expect(two!).toBeLessThan(six!);
    expect(six!).toBeLessThan(nine!);
    expect(state.table('boardCardDeps').by('cardId', seeded.cards[5]!).map((edge) => edge.dependsOnCardId)).toEqual([seeded.cards[1]]);
    const events = await db
      .select()
      .from(schema.coordProjectEvents)
      .where(and(eq(schema.coordProjectEvents.projectId, seeded.projectId), eq(schema.coordProjectEvents.eventType, 'board')));
    expect(events.map((event) => event.action)).toEqual(['board.imported']);
    const priorities = [
      { card_id: seeded.cards[2], number: 2, priority: 90 },
      { card_id: seeded.cards[6], number: 6, priority: 10 },
      { card_id: seeded.cards[9], number: 9, priority: -1 },
    ];
    expect((events[0]!.payloadJson as { priorities: unknown }).priorities).toEqual(priorities);
    expect(mine.report!.priorities).toEqual(priorities);
    const [record] = await db.select().from(schema.boardImports).where(eq(schema.boardImports.projectId, seeded.projectId));
    expect(record).toMatchObject({ status: 'executed', kind: COCO_SOURCE, createdById: 'system' });
    expect(pendingCocoImports(owner.runtime.state.snapshot()).map((project) => project.id)).not.toContain(seeded.projectId);
  });

  it('keeps the changelog link and the 1.0 card history', async () => {
    const [changelog] = await db.select().from(schema.coordProjectChangelog).where(eq(schema.coordProjectChangelog.id, changelogId));
    const card = owner.runtime.state.snapshot().table('boardCards').get(changelog!.cardId!)!;
    expect(card.number).toBe(2);
    const history = await cardHistory(db, owner.runtime.state.snapshot(), card, {});
    expect(history.events.map((event) => event.type)).toContain('card.created');
  });

  it('turns the live claim into a connection-bound lease and lets the uncertain one lapse after the grace', async () => {
    const state = () => owner.runtime.state.snapshot();
    const lease = (number: number) => state().table('boardLeases').by('cardId', seeded.cards[number]!).find((row) => !row.releasedAt);
    expect(lease(2)).toMatchObject({
      holderId: `agent:${agent.address}`,
      generation: 1,
      sessionId: agent.session,
      nativeInstanceId: agent.instance,
      disconnectedAt: null,
      channel: 'import',
      role: 'code',
    });
    expect(lease(3)).toMatchObject({ holderId: 'legacy:host:7:fixture', generation: 1 });
    const lapses = Date.parse(lease(3)!.expiresAt);
    expect(lapses - owner.clock.now()).toBe(3_600_000);
    expect(lease(3)!.disconnectedAt).not.toBeNull();
    expect(lease(6)).toBeUndefined();
    expect(state().table('boardCards').get(seeded.cards[6]!)!.leaseGeneration).toBe(0);
    stopTracker = trackBoardLeases(owner.runtime, { now: () => owner.clock.now() });
    owner.clock.advance(3_599_000);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(lease(3)).toBeDefined();
    owner.clock.advance(2_000);
    await until(() => lease(3) === undefined, 'the imported uncertain lease to lapse');
    // The attached holder keeps its lease past the grace.
    owner.clock.advance(3_600_000);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(lease(2)?.disconnectedAt).toBeNull();
    const [expired] = await db.select().from(schema.boardLeases).where(eq(schema.boardLeases.cardId, seeded.cards[3]!));
    expect(expired).toMatchObject({ releaseReason: 'expired' });
  });

  it('runs a second time without changing anything', async () => {
    const before = boardFootprint(owner, seeded.projectId);
    const report = await execute(owner, seeded.slug);
    expect(report.counts).toMatchObject({ cards_created: 0, cards_updated: 0, cards_unchanged: 7, boards_created: 0, columns_created: 0, deps_created: 0, leases_created: 0 });
    expect(report.changed).toBe(false);
    expect(report.previous_import_at).not.toBeNull();
    const after = boardFootprint(owner, seeded.projectId);
    expect(after.seq).toBe(before.seq);
    for (const name of ['boardBoards', 'boardColumns', 'boardCards', 'boardCardDeps', 'boardLeases'] as const)
      expect(owner.runtime.state.snapshot().table(name).all()).toEqual(before.rows[OWNED_TABLE_NAMES.filter((n) => n.startsWith('board')).indexOf(name)]!.all());
  });

  it('brings in a change from the old table, then is unchanged again', async () => {
    await oldCommand(owner, (ctx) => {
      stageUpdate(ctx, 'coordProjectCards', seeded.cards[1]!, { title: 'Renamed on the old board', columnId: seeded.columns.planning! });
      stageInsert(ctx, 'coordProjectCardDeps', { id: randomUUID(), projectId: seeded.projectId, cardId: seeded.cards[1]!, dependsOnCardId: seeded.cards[9]!, createdAt: T0 });
      return null;
    });
    const report = await execute(owner, seeded.slug);
    expect(report.counts).toMatchObject({ cards_updated: 1, cards_unchanged: 6, conflicts: 0, deps_created: 1 });
    const card = owner.runtime.state.snapshot().table('boardCards').get(seeded.cards[1]!)!;
    expect(card).toMatchObject({ title: 'Renamed on the old board', columnId: seeded.columns.planning, revision: 2, importedRevision: 2 });
    const events = await db
      .select()
      .from(schema.coordProjectEvents)
      .where(and(eq(schema.coordProjectEvents.projectId, seeded.projectId), eq(schema.coordProjectEvents.cardId, seeded.cards[1]!)));
    expect(events.map((event) => event.action)).toContain('card.updated');
    const again = await execute(owner, seeded.slug);
    expect(again.counts).toMatchObject({ cards_updated: 0, cards_unchanged: 7, conflicts: 0 });
  });

  it('reports a card changed on both sides as a conflict and writes nothing for it', async () => {
    await owner.service.write('board_card_update', managerActor, {
      request_id: rid(),
      slug: seeded.slug,
      card: 9,
      expected_revision: 1,
      patch: { goal: 'Changed on the new board' },
    });
    await oldCommand(owner, (ctx) => {
      stageUpdate(ctx, 'coordProjectCards', seeded.cards[9]!, { title: 'Changed on the old board too' });
      return null;
    });
    const before = owner.runtime.state.snapshot().table('boardCards').get(seeded.cards[9]!)!;
    const report = await execute(owner, seeded.slug);
    expect(report.conflicts).toEqual([expect.objectContaining({ reason: 'locally_modified', card_id: seeded.cards[9], number: 9 })]);
    expect(report.counts.cards_updated).toBe(0);
    expect(owner.runtime.state.snapshot().table('boardCards').get(seeded.cards[9]!)).toBe(before);
  });

  it('gives an old card whose number the new board used meanwhile the next free number', async () => {
    const created = (await owner.service.write('board_card_create', managerActor, { request_id: rid(), slug: seeded.slug, title: 'New-board card' })).result as unknown as { number: number };
    expect(created.number).toBe(10);
    const late = randomUUID();
    await oldCommand(owner, (ctx) => {
      stageInsert(ctx, 'coordProjectCards', {
        id: late,
        projectId: seeded.projectId,
        boardId: seeded.boardId,
        columnId: seeded.columns.backlog!,
        cardNumber: 10,
        title: 'Created on the old board after a rollback',
        detail: '',
        labels: null,
        priority: 0,
        blockedReason: null,
        sourceTodoId: null,
        dueAt: null,
        createdByHostId: 7,
        claimRole: null,
        claimedByHostId: null,
        claimedByUsername: null,
        claimedWorktreePath: null,
        claimedWorktreeHash: null,
        claimedAgentBusAddressId: null,
        claimClientRequestId: null,
        claimSessionId: null,
        claimBindingGeneration: null,
        claimNativeInstanceId: null,
        claimUncertaintyReason: null,
        claimedAt: null,
        claimReleasedAt: null,
        claimReleaseReason: null,
        enteredColumnAt: T0,
        archivedAt: null,
        createdAt: T0,
        updatedAt: T0,
      });
      stageUpdate(ctx, 'coordProjectBoards', seeded.boardId, { nextCardNumber: 11 });
      return null;
    });
    const report = await execute(owner, seeded.slug);
    expect(report.renumbered).toEqual([{ card_id: late, old_number: 10, new_number: 11 }]);
    const state = owner.runtime.state.snapshot();
    expect(state.table('boardCards').get(late)).toMatchObject({ number: 11, sourceNumber: 10 });
    expect(state.table('boardBoards').get(seeded.boardId)!.nextCardNumber).toBe(12);
    const [event] = await db
      .select()
      .from(schema.coordProjectEvents)
      .where(and(eq(schema.coordProjectEvents.projectId, seeded.projectId), eq(schema.coordProjectEvents.action, 'board.imported')))
      .orderBy(sql`seq desc`)
      .limit(1);
    expect((event!.payloadJson as { renumbered: unknown[] }).renumbered).toEqual(report.renumbered);
  });

  it('refuses agents and lists the imports', async () => {
    const other = agentActor(owner, { attach: true });
    await expect(owner.service.write('board_import_execute', other.actor, { request_id: rid(), slug: seeded.slug })).rejects.toMatchObject({ boardCode: 'forbidden' });
    const listed = (await owner.service.read('board_import_report', managerActor, { slug: seeded.slug })) as { imports: { status: string }[]; report: unknown };
    expect(listed.imports.length).toBeGreaterThanOrEqual(5);
    expect(listed.imports.every((row) => row.status === 'executed')).toBe(true);
    other.detach();
  });

  it('re-places a card by a changed old priority, but never moves a card reordered on the new board', async () => {
    const card = (n: number) => owner.runtime.state.snapshot().table('boardCards').get(seeded.cards[n]!)!;
    // Untouched on the new board: the old side's new priority (90 -> 5) puts #2 after #6 (10) and before #9 (-1).
    await oldCommand(owner, (ctx) => {
      stageUpdate(ctx, 'coordProjectCards', seeded.cards[2]!, { priority: 5 });
      return null;
    });
    const report = await execute(owner, seeded.slug);
    expect(report.counts.cards_updated).toBe(1);
    expect(report.priorities).toEqual([{ card_id: seeded.cards[2], number: 2, priority: 5 }]);
    expect(card(2).prio).toBe('normal');
    expect(card(6).position).toBeLessThan(card(2).position);
    expect(card(2).position).toBeLessThan(card(9).position);
    // Moved on the new board: an old-side priority change is a conflict and the card keeps its place.
    await owner.service.write('board_card_reorder', managerActor, {
      request_id: rid(),
      slug: seeded.slug,
      card: 6,
      expected_revision: card(6).revision,
      after: 9,
    });
    const moved = card(6);
    expect(moved.position).toBeGreaterThan(card(9).position);
    await oldCommand(owner, (ctx) => {
      stageUpdate(ctx, 'coordProjectCards', seeded.cards[6]!, { priority: 100 });
      return null;
    });
    const again = await execute(owner, seeded.slug);
    expect(again.conflicts).toContainEqual(expect.objectContaining({ reason: 'locally_modified', card_id: seeded.cards[6] }));
    expect(again.counts.cards_updated).toBe(0);
    expect(card(6)).toBe(moved);
  });

  it('records a failed import as an admin event and leaves the project pending', async () => {
    const lone = await seedOldBoard(db, { cards: [{ number: 1, lane: 'backlog' }] });
    const fresh = await boardOwner(db);
    try {
      const project = fresh.runtime.state.snapshot().table('coordProjects').get(lone.projectId)!;
      await recordCocoImportFailure(fresh.runtime, project, new BoardError('precondition_failed', 'Synthetic failure'), fresh.clock.now());
      const [row] = await db.select().from(schema.boardImports).where(eq(schema.boardImports.projectId, lone.projectId));
      expect(row).toMatchObject({ status: 'failed', report: { error: { code: 'precondition_failed' } } });
      const events = await db.select().from(schema.adminEvents).where(eq(schema.adminEvents.type, 'board.import_failed'));
      expect(events.some((event) => (event.payload as { project_id: number }).project_id === lone.projectId)).toBe(true);
      expect(pendingCocoImports(fresh.runtime.state.snapshot()).map((p) => p.id)).toContain(lone.projectId);
    } finally {
      fresh.close();
      await dropSeeded(db, [lone.projectId]);
      await db.delete(schema.adminEvents).where(eq(schema.adminEvents.type, 'board.import_failed'));
    }
  });
});

describe.skipIf(!handle)('board export', () => {
  // A skipped describe still runs its body to collect tests: no handle without a database.
  const db = handle?.db as NonNullable<typeof handle>['db'];
  let owner: BoardOwner;
  let seeded: Seeded;
  let root: string;
  let service: BoardService;

  beforeAll(async () => {
    root = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), 'board-export-'));
    seeded = await seedOldBoard(db, {
      cards: [
        { number: 1, lane: 'backlog' },
        { number: 2, lane: 'coding', claim: 'uncertain' },
        { number: 3, lane: 'done' },
      ],
      deps: [[2, 1]],
    });
    owner = await boardOwner(db);
    service = new BoardService({ db: owner.db, runtime: owner.runtime, now: () => owner.clock.now(), storageRoot: root });
    await service.write('board_import_execute', managerActor, { request_id: rid(), slug: seeded.slug });
    await service.write('board_comment_add', managerActor, { request_id: rid(), slug: seeded.slug, card: 1, body: 'A synthetic comment body' });
  });
  afterAll(async () => {
    owner?.close();
    if (seeded) await dropSeeded(db, [seeded.projectId]);
    if (root) await rm(root, { recursive: true, force: true });
  });
  afterEach(async () => {
    await db.delete(schema.boardExports).where(eq(schema.boardExports.projectId, seeded.projectId));
  });

  it('writes a gzip JSON file whose counts match its contents and the board', async () => {
    const { result } = await service.write('board_export_create', managerActor, { request_id: rid(), scope: 'project', slug: seeded.slug });
    const view = result as unknown as { id: string; counts: Record<string, number>; sha256: string; size_bytes: number };
    const file = exportFile(owner.runtime.state.snapshot(), root, view.id, owner.clock.now());
    const bytes = await readFile(file.path);
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(view.sha256);
    expect(bytes.length).toBe(view.size_bytes);
    expect((await stat(file.path)).mode & 0o777).toBe(0o600);
    const document = JSON.parse(gunzipSync(bytes).toString('utf8')) as Record<string, unknown[]> & { format: string; counts: Record<string, number> };
    expect(document.format).toBe('orchestrator-board-export/1');
    for (const [section, count] of Object.entries(view.counts)) expect(document[section]!.length, section).toBe(count);
    expect(document.counts).toEqual(view.counts);
    expect(view.counts).toMatchObject({ projects: 1, boards: 1, columns: 7, cards: 3, deps: 1, leases: 1, comments: 1, imports: 1 });
    const comment = document.comments![0] as { body: string; card_id: string };
    expect(comment).toMatchObject({ body: 'A synthetic comment body', card_id: seeded.cards[1] });
    expect(document.events!.length).toBeGreaterThanOrEqual(2);
    const listed = (await service.read('board_exports_list', managerActor, { slug: seeded.slug })) as { exports: { id: string }[] };
    expect(listed.exports.map((row) => row.id)).toContain(view.id);
  });

  it('previews an export without a file or a row', async () => {
    const before = await readdir(join(root, EXPORT_DIR)).catch(() => []);
    const preview = await service.write('board_export_create', managerActor, { request_id: rid(), scope: 'project', slug: seeded.slug, dry_run: true });
    expect(preview.dry_run).toBe(true);
    expect((preview.result as { counts: { cards: number } }).counts.cards).toBe(3);
    expect(await readdir(join(root, EXPORT_DIR)).catch(() => [])).toEqual(before);
    expect(await db.select().from(schema.boardExports).where(eq(schema.boardExports.projectId, seeded.projectId))).toEqual([]);
  });

  it('replays an export request without writing a second file', async () => {
    const id = rid();
    const first = await service.write('board_export_create', managerActor, { request_id: id, scope: 'project', slug: seeded.slug });
    const files = await readdir(join(root, EXPORT_DIR));
    const again = await service.write('board_export_create', managerActor, { request_id: id, scope: 'project', slug: seeded.slug });
    expect(again.replayed).toBe(true);
    expect(again.result).toEqual(first.result);
    expect(await readdir(join(root, EXPORT_DIR))).toEqual(files);
  });

  it('expires an export with its file and sweeps orphans', async () => {
    const { result } = await service.write('board_export_create', managerActor, { request_id: rid(), scope: 'project', slug: seeded.slug });
    const view = result as unknown as { id: string; expires_at: string };
    const path = exportFile(owner.runtime.state.snapshot(), root, view.id, owner.clock.now()).path;
    expect(await expireExport(owner.runtime, root, view.id, owner.clock.now())).toBe(false);
    expect(await expireExport(owner.runtime, root, view.id, Date.parse(view.expires_at))).toBe(true);
    expect(owner.runtime.state.snapshot().table('boardExports').get(view.id)).toBeUndefined();
    await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' });
    await mkdir(join(root, EXPORT_DIR), { recursive: true });
    const stale = join(root, EXPORT_DIR, `${randomUUID()}.json.gz`);
    const recent = join(root, EXPORT_DIR, `${randomUUID()}.json.gz`);
    await writeFile(stale, 'x');
    await writeFile(recent, 'x');
    const old = new Date(Date.now() - 2 * 3_600_000);
    await utimes(stale, old, old);
    const removed = await sweepOrphanExports(owner.runtime.state.snapshot(), root, Date.now());
    expect(removed).toEqual([`${EXPORT_DIR}/${stale.split('/').pop()}`]);
    await expect(stat(recent)).resolves.toBeDefined();
    await rm(recent);
  });

  it('exports the fleet', async () => {
    const { result } = await service.write('board_export_create', managerActor, { request_id: rid(), scope: 'fleet' });
    const view = result as unknown as { scope: string; counts: { boards: number; projects: number } };
    expect(view.scope).toBe('fleet');
    expect(view.counts.boards).toBeGreaterThanOrEqual(1);
    await db.delete(schema.boardExports).where(eq(schema.boardExports.scope, 'fleet'));
  });
});

/**
 * The cutover preview over a synthetic copy of the production shapes read on
 * 2026-12-15: 29 boards (22 software, 7 migration), 203 lanes, 183 cards with
 * the observed priority spread, 67 labelled, 14 blocked, 1 due, 6 dependencies,
 * 126 released claims and one live, uncertain claim.
 */
describe.skipIf(!handle)('import preview over a production-shaped data set', () => {
  // A skipped describe still runs its body to collect tests: no handle without a database.
  const db = handle?.db as NonNullable<typeof handle>['db'];
  const projects: Seeded[] = [];
  let owner: BoardOwner;
  const PRIORITIES = [...Array(128).fill(0), ...Array(55).fill(0).map((_, i) => [1, 2, 3, 10, 20, 40, 50, 55, 60, 65, 70, 80, 85, 90, 95, 100][i % 16]!)];

  beforeAll(async () => {
    let cardIndex = 0;
    for (let board = 0; board < 29; board++) {
      const keys = board < 22 ? SOFTWARE : MIGRATION;
      const count = board < 9 ? 7 : 6; // 9 × 7 + 20 × 6 = 183
      const cards: OldCardSeed[] = [];
      for (let n = 1; n <= count; n++, cardIndex++)
        cards.push({
          number: n,
          lane: keys[cardIndex % 6]!,
          priority: PRIORITIES[cardIndex]!,
          labels: cardIndex % 11 < 4 ? ['synthetic'] : null,
          blockedReason: cardIndex % 13 === 0 && cardIndex < 182 ? 'Synthetic reason' : null,
          dueAt: cardIndex === 5 ? '2027-01-15T00:00:00.000Z' : null,
          claim: cardIndex === 42 ? 'uncertain' : cardIndex < 127 ? 'released' : undefined,
        });
      projects.push(await seedOldBoard(db, { keys, cards, deps: board < 6 ? [[2, 1]] : [] }));
    }
    owner = await boardOwner(db);
  }, 120_000);
  afterAll(async () => {
    owner?.close();
    await dropSeeded(db, projects.map((p) => p.projectId));
  }, 120_000);

  it('previews every project and writes nothing', async () => {
    const before = owner.runtime.state.snapshot();
    const started = performance.now();
    const preview = (await owner.service.read('board_import_preview', managerActor, {})) as unknown as { projects: CocoImportReport[] };
    const elapsed = performance.now() - started;
    const mine = preview.projects.filter((report) => projects.some((p) => p.projectId === report.project.id));
    expect(mine).toHaveLength(29);
    const total = (key: keyof CocoImportReport['counts']) => mine.reduce((sum, report) => sum + report.counts[key], 0);
    expect({
      boards: total('boards_created'),
      columns: total('columns_created'),
      cards: total('cards_created'),
      deps: total('deps_created'),
      leases: total('leases_created'),
      conflicts: total('conflicts'),
    }).toEqual({ boards: 29, columns: 203, cards: 183, deps: 6, leases: 1, conflicts: 0 });
    expect(mine.flatMap((report) => report.leases).every((lease) => !lease.connected && lease.lapses_at)).toBe(true);
    expect(mine.filter((report) => report.boards[0]!.preset === 'migration')).toHaveLength(7);
    // 55 cards had a priority above 0; none becomes urgent, all keep the integer in the report.
    expect(mine.flatMap((report) => report.priorities)).toHaveLength(55);
    expect(owner.runtime.state.snapshot()).toBe(before);
    expect(elapsed).toBeLessThan(10_000);
  });
});
