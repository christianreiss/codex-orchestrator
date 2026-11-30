import { ownerRuntimeFor } from '../../control-plane/state/runtime.js';
import { OwnedChattyStore } from './owner-store.js';
import { randomUUID } from 'node:crypto';
import { and, asc, desc, eq, gt, inArray, lt, notInArray } from 'drizzle-orm';
import type { Database } from '../../db/client.js';
import {
  adminSessions,
  adminUsers,
  chattyActions,
  chattyConversations,
  chattyEvents,
  chattyRuns,
  chattySessions,
  versions,
} from '../../db/schema.js';
import type { Keyring } from '../../security/keyring.js';
import { encrypt, decrypt } from '../../security/secret-box.js';
import { ConflictError, ForbiddenError, NotFoundError } from '../../http/errors.js';
import { AdminEventsService } from '../admin-events.js';
import { roleHasCapability } from '../../security/capabilities.js';
import {
  ACTIVE_STATUSES,
  CHATTY_HISTORY_LIMIT,
  CHATTY_HISTORY_MS,
  conversationTitle,
  DEFAULT_SETTINGS,
  settingsSchema,
  signature,
  type ChattyActor,
  type ChattySelection,
  type EventKind,
  type RunStatus,
} from './contracts.js';
import type { ChattyPhase } from './presentation.js';

export type Run = typeof chattyRuns.$inferSelect;
export type Session = typeof chattySessions.$inferSelect;
export interface RunState {
  messages: Array<{ role: string; content: unknown }>;
  sources: string[];
  selection?: ChattySelection;
  tools?: string[];
  preferredEngine?: import('../../util/engine.js').Engine;
  toolCalls?: number;
  searchedSkills?: boolean;
  /** An answer with unverifiable elements already received its one correction turn. */
  elementsRetried?: boolean;
  reads?: Record<string, { sha256: string; offset: number; complete: boolean }>;
  /** The operator declined a change: exactly one closing model step follows, and it cannot run a tool. */
  closing?: boolean;
}

/**
 * `active.phase` "tool" is an in-process overlay: the run row only knows
 * `running`, and a migration for a sub-second state would be wasteful. A run
 * executing in another API process shows "thinking" until its next event.
 */
const toolPhases = new Set<string>();
const phaseListeners = new Set<() => void>();
export function setToolPhase(runId: string, on: boolean) {
  if (on === toolPhases.has(runId)) return;
  if (on) toolPhases.add(runId);
  else toolPhases.delete(runId);
  for (const listener of phaseListeners) listener();
}
/** Owner-mode SSE subscribes here: the overlay is not owner state, so the state subscription cannot see it. */
export function onPhaseChange(listener: () => void) {
  phaseListeners.add(listener);
  return () => void phaseListeners.delete(listener);
}
export function activeView(
  r: { id: string; status: string; generation: number; steps: number; createdAt: string },
  pendingActionId: string | null,
) {
  const phase: ChattyPhase =
    r.status === 'queued'
      ? 'queued'
      : r.status === 'waiting_input'
        ? 'waiting_input'
        : r.status === 'waiting_confirmation'
          ? 'waiting_confirmation'
          : toolPhases.has(r.id)
            ? 'tool'
            : 'thinking';
  return {
    id: r.id,
    status: r.status,
    generation: r.generation,
    steps: r.steps,
    phase,
    started_at: r.createdAt,
    pending_action_id: r.status === 'waiting_confirmation' ? pendingActionId : null,
  };
}
export interface ConversationOutline {
  title: string;
  createdAt: string;
  updatedAt: string;
}
export const now = () => new Date().toISOString();
export const later = (ms: number) => new Date(Date.now() + ms).toISOString();

export class ChattyStore {
  constructor(
    readonly db: Database,
    readonly keyring: Keyring,
    /** Told after every submit, so a sleeping scheduler checks at once. */
    private readonly submitted: () => void = () => {},
  ) {}
  get owned(): OwnedChattyStore | undefined { return ownerRuntimeFor(this.db) ? new OwnedChattyStore(this) : undefined; }
  seal(value: unknown) {
    return encrypt(JSON.stringify(value), this.keyring);
  }
  open<T>(value: string): T {
    return JSON.parse(decrypt(value, this.keyring)) as T;
  }
  async settings() {
    if (this.owned) return this.owned.settings();
    const killed = (await this.db.select().from(versions).where(eq(versions.name, 'api_disabled')))[0];
    const row = (await this.db.select().from(versions).where(eq(versions.name, 'chatty_settings')))[0];
    if (killed?.version === '1') return { ...DEFAULT_SETTINGS, enabled: false };
    return row?.version ? settingsSchema.parse(JSON.parse(row.version)) : DEFAULT_SETTINGS;
  }
  async session(userId: number, db = this.db): Promise<Session> {
    if (this.owned) return this.owned.session(userId);
    await db
      .insert(chattySessions)
      .values({ userId, generation: 1, selection: { engine: null, model: null }, updatedAt: now() })
      .onDuplicateKeyUpdate({ set: { userId } });
    return (await db.select().from(chattySessions).where(eq(chattySessions.userId, userId)))[0]!;
  }
  async lockSession(userId: number, db: Database) {
    if (this.owned) return this.owned.sessionRow(userId);
    const row = (
      await db.select().from(chattySessions).where(eq(chattySessions.userId, userId)).for('update')
    )[0];
    if (!row) throw new NotFoundError('Chatty session not found');
    return row;
  }
  async authorize(actor: ChattyActor, db = this.db) {
    if (this.owned) return this.owned.authorize(actor);
    const row = (
      await db
        .select({ user: adminUsers })
        .from(adminSessions)
        .innerJoin(adminUsers, eq(adminUsers.id, adminSessions.userId))
        .where(
          and(
            eq(adminSessions.id, actor.sessionId),
            eq(adminSessions.userId, actor.userId),
            gt(adminSessions.expiresAt, now()),
          ),
        )
    )[0];
    if (!row?.user.active || !roleHasCapability(row.user.accessLevel, 'chatty.use'))
      throw new ForbiddenError('Chatty access was revoked');
    return row.user;
  }
  async event(
    db: Database,
    session: Pick<Session, 'userId' | 'generation'>,
    runId: string | null,
    kind: EventKind,
    body: unknown,
  ) {
    await db.insert(chattyEvents).values({
      userId: session.userId,
      generation: session.generation,
      runId,
      kind,
      bodyEnc: this.seal(body),
      createdAt: now(),
    });
  }
  async events(userId: number, generation: number, after = 0, before?: number) {
    const rows = await this.db
      .select()
      .from(chattyEvents)
      .where(
        and(
          eq(chattyEvents.userId, userId),
          eq(chattyEvents.generation, generation),
          gt(chattyEvents.id, after),
          before === undefined ? undefined : lt(chattyEvents.id, before),
        ),
      )
      .orderBy(before === undefined && after > 0 ? asc(chattyEvents.id) : desc(chattyEvents.id))
      .limit(100);
    return rows
      .sort((a, b) => a.id - b.id)
      .map(({ bodyEnc, ...row }) => ({ ...row, body: this.open<Record<string, unknown>>(bodyEnc) }));
  }
  async active(userId: number) {
    if (this.owned) return this.owned.active(userId);
    const r = (
      await this.db
        .select()
        .from(chattyRuns)
        .where(and(eq(chattyRuns.userId, userId), inArray(chattyRuns.status, ACTIVE_STATUSES)))
        .limit(1)
    )[0];
    if (!r) return null;
    const pending =
      r.status === 'waiting_confirmation'
        ? (
            await this.db
              .select({ id: chattyActions.id })
              .from(chattyActions)
              .where(and(eq(chattyActions.runId, r.id), eq(chattyActions.status, 'pending')))
              .limit(1)
          )[0]?.id ?? null
        : null;
    return activeView(r, pending);
  }
  async hasReceipt(userId: number, clientMessageId: string) {
    return (
      (
        await this.db
          .select({ id: chattyRuns.id })
          .from(chattyRuns)
          .where(and(eq(chattyRuns.userId, userId), eq(chattyRuns.clientMessageId, clientMessageId)))
          .limit(1)
      ).length > 0
    );
  }
  async submit(
    actor: ChattyActor,
    input: { client_message_id: string; generation: number; text: string; context?: unknown; mentions?: unknown[] },
  ) {
    const result = this.owned ? await this.owned.submit(actor, input) : await this.submitOnce(actor, input);
    this.submitted();
    return result;
  }

  private async submitOnce(
    actor: ChattyActor,
    input: { client_message_id: string; generation: number; text: string; context?: unknown; mentions?: unknown[] },
  ) {
    await this.session(actor.userId);
    return this.db.transaction(async (tx) => {
      const db = tx as unknown as Database;
      const session = await this.lockSession(actor.userId, db);
      await this.authorize(actor, db);
      const hash = signature(input);
      const previous = (
        await db
          .select()
          .from(chattyRuns)
          .where(
            and(eq(chattyRuns.userId, actor.userId), eq(chattyRuns.clientMessageId, input.client_message_id)),
          )
      )[0];
      if (previous) {
        if (previous.requestHash !== hash || previous.generation !== session.generation)
          throw new ConflictError('Request ID belongs to a different request or cleared conversation');
        return { id: previous.id, status: previous.status };
      }
      if (session.generation !== input.generation)
        throw new ConflictError('Conversation was cleared; reload before sending');
      const active = await db
        .select({ id: chattyRuns.id })
        .from(chattyRuns)
        .where(and(eq(chattyRuns.userId, actor.userId), inArray(chattyRuns.status, ACTIVE_STATUSES)));
      if (active.length)
        throw new ConflictError('A Chatty request is already active; stop or answer it first');
      // The settings row is also the installation-wide scheduler mutex.
      await this.schedulerLock(db);
      const queued = await db
        .select({ id: chattyRuns.id })
        .from(chattyRuns)
        .where(eq(chattyRuns.status, 'queued'));
      if (queued.length >= (await this.settings()).queue_limit)
        throw new ConflictError('Chatty queue is full');
      const id = randomUUID();
      await db.insert(chattyRuns).values({
        id,
        userId: actor.userId,
        adminSessionId: actor.sessionId,
        generation: session.generation,
        clientMessageId: input.client_message_id,
        requestHash: hash,
        status: 'queued',
        inputEnc: this.seal(input),
        stateEnc: this.seal({ messages: [], sources: [], selection: session.selection } satisfies RunState),
        createdAt: now(),
        updatedAt: now(),
      });
      await this.event(db, session, id, 'user', { text: input.text, context: input.context ?? null, ...(input.mentions?.length ? { mentions: input.mentions } : {}) });
      return { id, status: 'queued' };
    });
  }
  async schedulerLock(db: Database) {
    await db
      .insert(versions)
      .values({ name: 'chatty_scheduler', version: '1', updatedAt: now() })
      .onDuplicateKeyUpdate({ set: { version: '1' } });
    await db.select().from(versions).where(eq(versions.name, 'chatty_scheduler')).for('update');
  }
  async claim(): Promise<Run | null> {
    if (this.owned) return this.owned.claim();
    const settings = await this.settings();
    if (!settings.enabled) return null;
    return this.db.transaction(async (tx) => {
      const db = tx as unknown as Database;
      await this.schedulerLock(db);
      // A locking read sees a concurrent completion/clear before deciding expiry.
      // Otherwise a stale snapshot could overwrite its terminal receipt.
      const running = await db
        .select()
        .from(chattyRuns)
        .where(eq(chattyRuns.status, 'running'))
        .for('update');
      // Expired claims never replay effects. Reconciliation is explicit.
      for (const r of running.filter((r) => !r.leaseUntil || r.leaseUntil < now())) {
        await db
          .update(chattyRuns)
          .set({ status: 'unknown', claimId: null, updatedAt: now() })
          .where(eq(chattyRuns.id, r.id));
        await this.event(db, r, r.id, 'status', {
          status: 'unknown',
          text: 'Execution was interrupted. Completed receipts remain valid; inspect the target before retrying.',
        });
      }
      if (running.filter((r) => r.leaseUntil && r.leaseUntil >= now()).length >= settings.concurrency)
        return null;
      const r = (
        await db
          .select()
          .from(chattyRuns)
          .where(eq(chattyRuns.status, 'queued'))
          .orderBy(asc(chattyRuns.createdAt))
          .limit(1)
          .for('update')
      )[0];
      if (!r) return null;
      if (Date.parse(r.updatedAt) < Date.now() - 300000) {
        await db
          .update(chattyRuns)
          .set({ status: 'failed', updatedAt: now() })
          .where(eq(chattyRuns.id, r.id));
        await this.event(db, r, r.id, 'status', {
          status: 'failed',
          text: 'Queue timeout; send again when capacity is available.',
        });
        return null;
      }
      const claimId = randomUUID();
      await db
        .update(chattyRuns)
        .set({ status: 'running', claimId, leaseUntil: later(45000), updatedAt: now() })
        .where(eq(chattyRuns.id, r.id));
      return { ...r, status: 'running', claimId, leaseUntil: later(45000) };
    });
  }
  async current(run: Run, db = this.db) {
    if (this.owned) return this.owned.current(run);
    await this.authorize({ userId: run.userId, sessionId: run.adminSessionId }, db);
    const s = (await db.select().from(chattySessions).where(eq(chattySessions.userId, run.userId)))[0];
    const query = db.select().from(chattyRuns).where(eq(chattyRuns.id, run.id));
    const r = (await (db === this.db ? query : query.for('update')))[0];
    if (
      !s ||
      s.generation !== run.generation ||
      r?.status !== 'running' ||
      r.claimId !== run.claimId ||
      !r.leaseUntil ||
      r.leaseUntil < now()
    )
      throw new ConflictError('Chatty request stopped or claim expired');
    return r;
  }
  async heartbeat(run: Run) {
    if (this.owned) { this.owned.current(run); return; }
    await this.current(run);
    await this.db
      .update(chattyRuns)
      .set({ leaseUntil: later(45000) })
      .where(
        and(
          eq(chattyRuns.id, run.id),
          eq(chattyRuns.claimId, run.claimId!),
          eq(chattyRuns.status, 'running'),
        ),
      );
  }
  async update(
    run: Run,
    state: RunState,
    status: RunStatus,
    elapsed: number,
    body?: { kind: EventKind; data: unknown },
  ) {
    if (this.owned) return this.owned.update(run, state, status, elapsed, body);
    await this.db.transaction(async (tx) => {
      const db = tx as unknown as Database;
      await this.lockSession(run.userId, db);
      const fresh = await this.current(run, db);
      await db
        .update(chattyRuns)
        .set({
          stateEnc: this.seal(state),
          status,
          steps: fresh.steps + 1,
          activeMs: fresh.activeMs + elapsed,
          updatedAt: now(),
          ...(status !== 'running' ? { claimId: null, leaseUntil: null } : {}),
        })
        .where(eq(chattyRuns.id, run.id));
      if (['succeeded', 'failed', 'cancelled'].includes(status))
        await new AdminEventsService(db).record(
          {
            type: 'chatty.run',
            payload: {
              user_id: run.userId,
              run_id: run.id,
              status,
              steps: fresh.steps + 1,
              active_ms: fresh.activeMs + elapsed,
              engine: state.preferredEngine ?? null,
            },
          },
          { broadcast: false },
        );
      if (body) await this.event(db, run, run.id, body.kind, body.data);
    });
  }
  async cancel(userId: number, id: string) {
    if (this.owned) return this.owned.cancel(userId, id);
    await this.db.transaction(async (tx) => {
      const db = tx as unknown as Database;
      const session = await this.lockSession(userId, db);
      const r = (
        await db
          .select()
          .from(chattyRuns)
          .where(and(eq(chattyRuns.id, id), eq(chattyRuns.userId, userId)))
      )[0];
      if (!r) throw new NotFoundError('Request not found');
      if (!ACTIVE_STATUSES.includes(r.status)) return;
      await db
        .update(chattyRuns)
        .set({ status: 'cancelled', claimId: null, updatedAt: now() })
        .where(eq(chattyRuns.id, id));
      await db
        .update(chattyActions)
        .set({ status: 'cancelled', updatedAt: now() })
        .where(and(eq(chattyActions.runId, id), inArray(chattyActions.status, ['pending', 'approved'])));
      await this.event(db, session, id, 'status', {
        status: 'cancelled',
        text: 'Stopped. Previously completed changes remain in effect.',
      });
    });
  }
  async clear(userId: number) {
    if (this.owned) return this.owned.clear(userId);
    return this.db.transaction(async (tx) => {
      const db = tx as unknown as Database;
      const session = await this.lockSession(userId, db);
      await db
        .update(chattySessions)
        .set({ generation: session.generation + 1, summaryEnc: null, updatedAt: now() })
        .where(eq(chattySessions.userId, userId));
      // Retain request IDs and hashes as content-free retry tombstones.
      await db
        .update(chattyRuns)
        .set({
          status: 'cancelled',
          inputEnc: this.seal(null),
          stateEnc: this.seal(null),
          claimId: null,
          leaseUntil: null,
          updatedAt: now(),
        })
        .where(eq(chattyRuns.userId, userId));
      // Match the scheduler's run -> event lock order during expiry sweeps.
      await db.delete(chattyEvents).where(eq(chattyEvents.userId, userId));
      await db.delete(chattyActions).where(eq(chattyActions.userId, userId));
      await db.delete(chattyConversations).where(eq(chattyConversations.userId, userId));
      return { generation: session.generation + 1 };
    });
  }
  /** First question and activity bounds of one generation; null when it has no events. */
  async outline(userId: number, generation: number, db = this.db): Promise<ConversationOutline | null> {
    const where = and(eq(chattyEvents.userId, userId), eq(chattyEvents.generation, generation));
    const [last] = await db.select({ createdAt: chattyEvents.createdAt }).from(chattyEvents).where(where).orderBy(desc(chattyEvents.id)).limit(1);
    if (!last) return null;
    const [first] = await db
      .select({ bodyEnc: chattyEvents.bodyEnc, createdAt: chattyEvents.createdAt })
      .from(chattyEvents)
      .where(and(where, eq(chattyEvents.kind, 'user')))
      .orderBy(asc(chattyEvents.id))
      .limit(1);
    const [start] = first ? [first] : await db.select({ createdAt: chattyEvents.createdAt }).from(chattyEvents).where(where).orderBy(asc(chattyEvents.id)).limit(1);
    return {
      title: conversationTitle(first ? this.open<{ text?: unknown }>(first.bodyEnc)?.text : ''),
      createdAt: start!.createdAt,
      updatedAt: last.createdAt,
    };
  }
  /**
   * "New chat": the current generation becomes a read-only archived conversation. Its
   * events stay; the active request is cancelled (its status lands in the old
   * conversation), run content becomes a retry tombstone and undecided actions go.
   * An empty conversation is not archived and burns no generation.
   */
  async archive(userId: number) {
    if (this.owned) return this.owned.archive(userId);
    return this.db.transaction(async (tx) => {
      const db = tx as unknown as Database;
      const session = await this.lockSession(userId, db);
      const outline = await this.outline(userId, session.generation, db);
      if (!outline) return { generation: session.generation, archived: false, cancelled: null as string | null };
      const cancelled = await this.retire(db, session, 'Stopped by New chat. Previously completed changes remain in effect.');
      await db
        .insert(chattyConversations)
        .values({ userId, generation: session.generation, titleEnc: this.seal(outline.title), createdAt: outline.createdAt, updatedAt: outline.updatedAt })
        .onDuplicateKeyUpdate({ set: { updatedAt: outline.updatedAt } });
      await db
        .update(chattySessions)
        .set({ generation: session.generation + 1, summaryEnc: null, updatedAt: now() })
        .where(eq(chattySessions.userId, userId));
      const overflow = await db
        .select({ generation: chattyConversations.generation })
        .from(chattyConversations)
        .where(eq(chattyConversations.userId, userId))
        .orderBy(desc(chattyConversations.generation))
        .offset(CHATTY_HISTORY_LIMIT)
        .limit(1000);
      for (const row of overflow) await this.dropGeneration(db, userId, row.generation);
      return { generation: session.generation + 1, archived: true, cancelled };
    });
  }
  /** Cancels the generation's active run and turns every run of it into a content-free tombstone. */
  private async retire(db: Database, session: Session, text: string) {
    const [active] = await db
      .select({ id: chattyRuns.id })
      .from(chattyRuns)
      .where(and(eq(chattyRuns.userId, session.userId), inArray(chattyRuns.status, ACTIVE_STATUSES)))
      .for('update');
    if (active) {
      await db.update(chattyRuns).set({ status: 'cancelled', claimId: null, leaseUntil: null, updatedAt: now() }).where(eq(chattyRuns.id, active.id));
      await this.event(db, session, active.id, 'status', { status: 'cancelled', text });
    }
    await db
      .update(chattyRuns)
      .set({ inputEnc: this.seal(null), stateEnc: this.seal(null), updatedAt: now() })
      .where(and(eq(chattyRuns.userId, session.userId), eq(chattyRuns.generation, session.generation)));
    await db
      .delete(chattyActions)
      .where(and(eq(chattyActions.userId, session.userId), eq(chattyActions.generation, session.generation), notInArray(chattyActions.status, ['executing', 'unknown'])));
    return active?.id ?? null;
  }
  /** Removes one archived generation's content. Actions with an open outcome keep their receipt. */
  private async dropGeneration(db: Database, userId: number, generation: number) {
    await db.delete(chattyEvents).where(and(eq(chattyEvents.userId, userId), eq(chattyEvents.generation, generation)));
    await db
      .delete(chattyActions)
      .where(and(eq(chattyActions.userId, userId), eq(chattyActions.generation, generation), notInArray(chattyActions.status, ['executing', 'unknown'])));
    await db.delete(chattyConversations).where(and(eq(chattyConversations.userId, userId), eq(chattyConversations.generation, generation)));
  }
  /** The history list: the current conversation (when it has messages) and the newest archived ones. */
  async conversations(userId: number) {
    const session = await this.session(userId);
    const rows = await this.db
      .select()
      .from(chattyConversations)
      .where(and(eq(chattyConversations.userId, userId), lt(chattyConversations.generation, session.generation)))
      .orderBy(desc(chattyConversations.generation))
      .limit(CHATTY_HISTORY_LIMIT);
    return this.listView(session.generation, await this.outline(userId, session.generation), rows);
  }
  listView(current: number, outline: ConversationOutline | null, rows: Array<typeof chattyConversations.$inferSelect>) {
    const cutoff = new Date(Date.now() - CHATTY_HISTORY_MS).toISOString();
    return {
      generation: current,
      limit: CHATTY_HISTORY_LIMIT,
      conversations: [
        ...(outline ? [{ generation: current, title: outline.title, created_at: outline.createdAt, updated_at: outline.updatedAt, current: true }] : []),
        ...rows
          .filter((row) => row.updatedAt > cutoff)
          .map((row) => ({ generation: row.generation, title: this.open<string>(row.titleEnc), created_at: row.createdAt, updated_at: row.updatedAt, current: false })),
      ],
    };
  }
  /** One conversation's events. Archived ones are read-only; the current one is the live session. */
  async conversation(userId: number, generation: number, before?: number) {
    const session = await this.session(userId);
    const outline = generation === session.generation ? await this.outline(userId, generation) : null;
    const row =
      generation === session.generation
        ? null
        : (
            await this.db
              .select()
              .from(chattyConversations)
              .where(and(eq(chattyConversations.userId, userId), eq(chattyConversations.generation, generation), gt(chattyConversations.updatedAt, new Date(Date.now() - CHATTY_HISTORY_MS).toISOString())))
          )[0];
    if (generation !== session.generation && !row) throw new NotFoundError('Conversation not found');
    const events = await this.events(userId, generation, 0, before);
    return {
      generation,
      current: generation === session.generation,
      read_only: generation !== session.generation,
      title: row ? this.open<string>(row.titleEnc) : (outline?.title ?? 'New conversation'),
      created_at: row?.createdAt ?? outline?.createdAt ?? null,
      updated_at: row?.updatedAt ?? outline?.updatedAt ?? null,
      events,
      has_older: events.length === 100,
    };
  }
  /**
   * Deletes one conversation. Deleting the current one also starts a new
   * conversation (its run is cancelled and the generation advances).
   */
  async deleteConversation(userId: number, generation: number) {
    if (this.owned) return this.owned.deleteConversation(userId, generation);
    return this.db.transaction(async (tx) => {
      const db = tx as unknown as Database;
      const session = await this.lockSession(userId, db);
      if (generation === session.generation) {
        const cancelled = await this.retire(db, session, 'Stopped. Previously completed changes remain in effect.');
        await this.dropGeneration(db, userId, generation);
        await db
          .update(chattySessions)
          .set({ generation: session.generation + 1, summaryEnc: null, updatedAt: now() })
          .where(eq(chattySessions.userId, userId));
        return { generation: session.generation + 1, deleted: true, cancelled };
      }
      const [row] = await db
        .select({ generation: chattyConversations.generation })
        .from(chattyConversations)
        .where(and(eq(chattyConversations.userId, userId), eq(chattyConversations.generation, generation)))
        .for('update');
      if (!row) throw new NotFoundError('Conversation not found');
      await this.dropGeneration(db, userId, generation);
      return { generation: session.generation, deleted: true, cancelled: null as string | null };
    });
  }
  async answer(actor: ChattyActor, id: string, text: string, generation: number) {
    if (this.owned) return this.owned.answer(actor, id, text, generation);
    await this.db.transaction(async (tx) => {
      const db = tx as unknown as Database;
      const session = await this.lockSession(actor.userId, db);
      await this.authorize(actor, db);
      if (generation !== session.generation) throw new ConflictError('Conversation was cleared');
      const r = (
        await db
          .select()
          .from(chattyRuns)
          .where(and(eq(chattyRuns.id, id), eq(chattyRuns.userId, actor.userId)))
      )[0];
      if (!r || r.status !== 'waiting_input' || r.generation !== session.generation)
        throw new ConflictError('Question is no longer pending');
      const state = this.open<RunState>(r.stateEnc);
      state.messages.push({ role: 'user', content: text });
      await db
        .update(chattyRuns)
        .set({
          adminSessionId: actor.sessionId,
          stateEnc: this.seal(state),
          status: 'queued',
          updatedAt: now(),
        })
        .where(eq(chattyRuns.id, id));
      await this.event(db, session, id, 'user', { text });
    });
  }
}
