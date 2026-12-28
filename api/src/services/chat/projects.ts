/**
 * Projects of Iris Chat: instructions, files and memories that a group of
 * conversations shares. Files and instructions are in the project's store
 * (`project-store.ts`); name and memories always stay with the chat.
 */
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { Database } from '../../db/client.js';
import { chatProjects } from '../../db/schema.js';
import { mutateOwnerState, type OwnerRuntime } from '../../control-plane/state/runtime.js';
import { stageDelete, stageUpdate } from '../../control-plane/state/rows.js';
import { ConflictError, NotFoundError } from '../../http/errors.js';
import type { Keyring } from '../../security/keyring.js';
import { MAX_PROJECTS, type ProjectHead, type ProjectView } from './contracts.js';
import type { ChatFileBytes } from './files.js';
import { type FleetProjects, FleetStore } from './fleet-store.js';
import { type ProjectStore, PrivateStore } from './project-store.js';
import { seal, unseal } from './sealed.js';
import type { ChatStore } from './store.js';

type Row = typeof chatProjects.$inferSelect;

export class ChatProjects {
  constructor(
    private readonly db: Database,
    private readonly keyring: Keyring,
    private readonly owner: OwnerRuntime,
    private readonly chat: ChatStore,
    private readonly bytes: ChatFileBytes,
    readonly fleet: FleetProjects,
  ) {}
  /** Where a project of this user keeps its files and instructions right now. */
  store(userId: number, id: string): ProjectStore {
    const row = this.owner.state.snapshot().table('chatProjects').get(id);
    if (row?.userId !== userId) throw new NotFoundError('Project not found');
    return this.open(row);
  }
  private open({ id, userId, fleetProjectId }: Pick<Row, 'id' | 'userId' | 'fleetProjectId'>): ProjectStore {
    return fleetProjectId === null
      ? new PrivateStore(this.db, this.keyring, this.chat, this.bytes, userId, id)
      : new FleetStore(this.fleet, this.bytes, userId, fleetProjectId);
  }
  private async head(row: Row): Promise<ProjectHead> {
    const store = this.open(row);
    return {
      id: row.id, name: unseal<string>(row.nameEnc, this.keyring), created_at: row.createdAt, updated_at: row.updatedAt,
      conversations: this.owner.state.snapshot().table('chatConversations').by('userId', row.userId).filter((conversation) => conversation.projectId === row.id).length,
      files: (await store.files()).length, fleet: store.link, writable: store.writable,
    };
  }
  async list(userId: number): Promise<ProjectHead[]> {
    const rows = await this.db.select().from(chatProjects).where(eq(chatProjects.userId, userId));
    return (await Promise.all(rows.map((row) => this.head(row)))).sort((a, b) => a.name.localeCompare(b.name));
  }
  async get(userId: number, id: string): Promise<ProjectView> {
    const [row] = await this.db.select().from(chatProjects).where(eq(chatProjects.id, id)).limit(1);
    if (row?.userId !== userId) throw new NotFoundError('Project not found');
    const { text, version } = await this.open(row).instructions();
    return { ...(await this.head(row)), instructions: text, instructions_version: version };
  }
  async create(userId: number, input: { name: string; instructions: string }): Promise<ProjectView> {
    const now = new Date().toISOString();
    const row: Row = { id: randomUUID(), userId, nameEnc: seal(input.name, this.keyring), instructionsEnc: seal(input.instructions, this.keyring), createdAt: now, updatedAt: now, fleetProjectId: null };
    await mutateOwnerState(this.owner, {
      kind: 'chat.project.create',
      payload: { userId, id: row.id },
      prepare: (c) => {
        if (c.draft.table('chatProjects').by('userId', userId).length >= MAX_PROJECTS) throw new ConflictError(`There can be at most ${MAX_PROJECTS} projects`, 'chat_projects_full');
        c.draft.upsert('chatProjects', row);
        c.write((tx) => tx.insert(chatProjects).values(row));
        return null;
      },
    });
    return this.get(userId, row.id);
  }
  /** Instructions are changed on the state the caller read; without one, on what is there. */
  async patch(userId: number, id: string, change: { name?: string; instructions?: string; instructions_version?: string }): Promise<ProjectView> {
    const store = this.store(userId, id);
    if (change.instructions !== undefined) await store.instruct(change.instructions, change.instructions_version ?? (await store.instructions()).version);
    if (change.name !== undefined) await this.rename(userId, id, change.name);
    return this.get(userId, id);
  }
  private async rename(userId: number, id: string, name: string): Promise<void> {
    await mutateOwnerState(this.owner, {
      kind: 'chat.project.patch',
      payload: { userId, id },
      prepare: (c) => {
        if (!c.draft.table('chatProjects').has(id)) throw new NotFoundError('Project not found');
        stageUpdate(c, 'chatProjects', id, { updatedAt: new Date().toISOString(), nameEnc: seal(name, this.keyring) });
        return null;
      },
    });
  }
  /** Its conversations stay, without a project; its files and memories go, a fleet project stays. Returns the files whose bytes can go. */
  async delete(userId: number, id: string): Promise<string[]> {
    this.store(userId, id);
    const files: string[] = [];
    await mutateOwnerState(this.owner, {
      kind: 'chat.project.delete',
      payload: { userId, id },
      prepare: (c) => {
        files.length = 0;
        for (const row of [...c.draft.table('chatConversations').by('userId', userId)]) if (row.projectId === id) stageUpdate(c, 'chatConversations', row.id, { projectId: null });
        for (const row of [...c.draft.table('chatFiles').by('userId', userId)])
          if (row.projectId === id) {
            files.push(row.id);
            stageDelete(c, 'chatFiles', row.id);
          }
        for (const row of [...c.draft.table('chatTasks').by('userId', userId)]) if (row.projectId === id) stageUpdate(c, 'chatTasks', row.id, { projectId: null });
        for (const row of [...c.draft.table('chatMemories').by('userId', userId)]) if (row.projectId === id) stageDelete(c, 'chatMemories', row.id);
        if (c.draft.table('chatProjects').has(id)) stageDelete(c, 'chatProjects', id);
        return null;
      },
    });
    return files;
  }
}
