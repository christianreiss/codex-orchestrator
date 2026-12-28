/** Projects of Iris Chat: instructions, files and memories that a group of conversations shares. */
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { Database } from '../../db/client.js';
import { chatProjects } from '../../db/schema.js';
import { mutateOwnerState, type OwnerRuntime } from '../../control-plane/state/runtime.js';
import { stageDelete, stageUpdate } from '../../control-plane/state/rows.js';
import { ConflictError, NotFoundError } from '../../http/errors.js';
import type { Keyring } from '../../security/keyring.js';
import { MAX_PROJECTS, type ProjectView } from './contracts.js';
import { seal, unseal } from './sealed.js';

type Row = typeof chatProjects.$inferSelect;

export class ChatProjects {
  constructor(
    private readonly db: Database,
    private readonly keyring: Keyring,
    private readonly owner: OwnerRuntime,
  ) {}
  private view(row: Row): ProjectView {
    const state = this.owner.state.snapshot();
    return {
      id: row.id, name: unseal<string>(row.nameEnc, this.keyring), instructions: unseal<string>(row.instructionsEnc, this.keyring), created_at: row.createdAt, updated_at: row.updatedAt,
      conversations: state.table('chatConversations').by('userId', row.userId).filter((conversation) => conversation.projectId === row.id).length,
      files: state.table('chatFiles').by('userId', row.userId).filter((file) => file.projectId === row.id).length,
    };
  }
  async list(userId: number): Promise<ProjectView[]> {
    const rows = await this.db.select().from(chatProjects).where(eq(chatProjects.userId, userId));
    return rows.map((row) => this.view(row)).sort((a, b) => a.name.localeCompare(b.name));
  }
  async get(userId: number, id: string): Promise<ProjectView> {
    const [row] = await this.db.select().from(chatProjects).where(eq(chatProjects.id, id)).limit(1);
    if (row?.userId !== userId) throw new NotFoundError('Project not found');
    return this.view(row);
  }
  async create(userId: number, input: { name: string; instructions: string }): Promise<ProjectView> {
    const now = new Date().toISOString();
    const row: Row = { id: randomUUID(), userId, nameEnc: seal(input.name, this.keyring), instructionsEnc: seal(input.instructions, this.keyring), createdAt: now, updatedAt: now };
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
  async patch(userId: number, id: string, change: { name?: string; instructions?: string }): Promise<ProjectView> {
    await this.get(userId, id);
    await mutateOwnerState(this.owner, {
      kind: 'chat.project.patch',
      payload: { userId, id },
      prepare: (c) => {
        if (!c.draft.table('chatProjects').has(id)) throw new NotFoundError('Project not found');
        stageUpdate(c, 'chatProjects', id, {
          updatedAt: new Date().toISOString(),
          ...(change.name === undefined ? {} : { nameEnc: seal(change.name, this.keyring) }),
          ...(change.instructions === undefined ? {} : { instructionsEnc: seal(change.instructions, this.keyring) }),
        });
        return null;
      },
    });
    return this.get(userId, id);
  }
  /** Its conversations stay, without a project; its files and memories go. Returns the files whose bytes can go. */
  async delete(userId: number, id: string): Promise<string[]> {
    await this.get(userId, id);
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
