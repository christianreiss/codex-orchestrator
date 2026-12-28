/** Tasks: a text the chat sends as its user at set times. */
import { createHash } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { Database } from '../../db/client.js';
import { chatTasks } from '../../db/schema.js';
import { mutateOwnerState, type OwnerRuntime } from '../../control-plane/state/runtime.js';
import { stageDelete, stageUpdate } from '../../control-plane/state/rows.js';
import type { OwnerStateSnapshot } from '../../control-plane/state/store.js';
import { ConflictError, NotFoundError, ValidationError } from '../../http/errors.js';
import type { Keyring } from '../../security/keyring.js';
import { checkTiming, nextOccurrence } from '../schedules/timing.js';
import { MAX_TASKS, TASK_GAP_MS, type ChatSelection, type TaskInput, type TaskView, type Timing } from './contracts.js';
import { seal, unseal } from './sealed.js';
import type { ChatStore } from './store.js';

type Row = typeof chatTasks.$inferSelect;

/** The next times from `now` on, or why there are none. */
export function upcoming({ time_zone: timezone, ...timing }: Timing, count: number, now = new Date()): string[] {
  let problem = '';
  checkTiming({ ...timing, timezone }, (message) => (problem ||= message));
  if (problem) throw new ValidationError(problem, { param: 'timing' });
  if (timing.kind === 'once') {
    const at = new Date(timing.at!);
    if (at <= now) throw new ValidationError('This time is over', { param: 'timing' });
    return [at.toISOString()];
  }
  const times: string[] = [];
  try {
    for (let from = now; times.length < count; from = new Date(times.at(-1)!)) times.push(nextOccurrence({ ...timing, timezone }, from)!);
  } catch {
    throw new ValidationError('This time never comes', { param: 'timing' });
  }
  return times;
}
/** The first time, once the task keeps its distance. */
function first(timing: Timing): string {
  const times = upcoming(timing, 12);
  if (times.some((time, index) => index > 0 && Date.parse(time) - Date.parse(times[index - 1]!) < TASK_GAP_MS))
    throw new ValidationError(`A task runs at most every ${TASK_GAP_MS / 60_000} minutes`, { param: 'timing' });
  return times[0]!;
}
/** The same UUID for the same run, so that a run that was cut off is not sent twice. */
export function uuidOf(text: string): string {
  const hex = createHash('sha256').update(text).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export class ChatTasks {
  constructor(
    private readonly db: Database,
    private readonly keyring: Keyring,
    private readonly owner: OwnerRuntime,
    private readonly store: ChatStore,
    private readonly choose: (userId: number, selection: ChatSelection | null) => Promise<ChatSelection>,
  ) {}
  private has(table: 'chatConversations' | 'chatProjects', id: string | null, userId: number): boolean {
    return !!id && this.owner.state.snapshot().table(table).get(id)?.userId === userId;
  }
  private view(row: Row): TaskView {
    return {
      id: row.id, name: unseal<string>(row.nameEnc, this.keyring), prompt: unseal<string>(row.promptEnc, this.keyring), timing: row.timing, selection: row.selection, web_search: row.webSearch === 1, mode: row.mode as TaskView['mode'],
      project_id: this.has('chatProjects', row.projectId, row.userId) ? row.projectId : null, same_chat: row.sameChat === 1, enabled: row.enabled === 1,
      next_at: row.nextAt, last_at: row.lastAt, conversation_id: this.has('chatConversations', row.conversationId, row.userId) ? row.conversationId : null, created_at: row.createdAt,
    };
  }
  async list(userId: number): Promise<TaskView[]> {
    const rows = await this.db.select().from(chatTasks).where(eq(chatTasks.userId, userId));
    return rows.sort((a, b) => (a.nextAt ?? '~').localeCompare(b.nextAt ?? '~') || a.createdAt.localeCompare(b.createdAt)).map((row) => this.view(row));
  }
  private async row(userId: number, id: string): Promise<Row> {
    const [row] = await this.db.select().from(chatTasks).where(eq(chatTasks.id, id)).limit(1);
    if (row?.userId !== userId) throw new NotFoundError('Task not found');
    return row;
  }
  /** Creates `id` or, with `existing`, rewrites it. A repeated creation changes nothing. */
  async save(userId: number, id: string, input: TaskInput, existing: boolean): Promise<TaskView> {
    if (existing) await this.row(userId, id);
    const now = new Date().toISOString(), nextAt = input.enabled ? first(input.timing) : null;
    const change = {
      nameEnc: seal(input.name, this.keyring), promptEnc: seal(input.prompt, this.keyring), timing: input.timing, selection: input.selection, webSearch: input.web_search ? 1 : 0, mode: input.mode,
      projectId: input.project_id, sameChat: input.same_chat ? 1 : 0, enabled: input.enabled ? 1 : 0, nextAt, updatedAt: now,
    };
    await mutateOwnerState(this.owner, {
      kind: 'chat.task.save',
      payload: { userId, id },
      prepare: (c) => {
        const tasks = c.draft.table('chatTasks'), held = tasks.get(id);
        if (input.project_id && c.draft.table('chatProjects').get(input.project_id)?.userId !== userId) throw new NotFoundError('Project not found');
        if (existing) {
          if (held?.userId !== userId) throw new NotFoundError('Task not found');
          stageUpdate(c, 'chatTasks', id, change);
        } else if (!held) {
          if (tasks.by('userId', userId).length >= MAX_TASKS) throw new ConflictError(`There can be at most ${MAX_TASKS} tasks`, 'chat_tasks_full');
          const row: Row = { id, userId, ...change, lastAt: null, conversationId: null, createdAt: now };
          c.draft.upsert('chatTasks', row);
          c.write((tx) => tx.insert(chatTasks).values(row));
        }
        return null;
      },
    });
    return this.view(await this.row(userId, id));
  }
  async delete(userId: number, id: string): Promise<void> {
    await mutateOwnerState(this.owner, {
      kind: 'chat.task.delete',
      payload: { userId, id },
      prepare: (c) => {
        if (c.draft.table('chatTasks').get(id)?.userId !== userId) throw new NotFoundError('Task not found');
        stageDelete(c, 'chatTasks', id);
        return null;
      },
    });
  }
  due(snapshot: OwnerStateSnapshot): Array<{ id: string; at: string }> {
    return snapshot.table('chatTasks').all().flatMap((row) => (row.nextAt && this.store.allowed(row.userId, snapshot) ? [{ id: row.id, at: row.nextAt }] : []));
  }
  /** Sends the text of a due task; `now` sends it besides its times. */
  async run(id: string, now?: { userId: number; key: string }): Promise<{ conversationId: string; userId: number } | null> {
    const [row] = await this.db.select().from(chatTasks).where(eq(chatTasks.id, id)).limit(1);
    if (!row || (now && row.userId !== now.userId)) throw new NotFoundError('Task not found');
    const slot = now?.key ?? row.nextAt, { userId } = row, task = this.view(row);
    if (!slot) return null;
    const kept = task.same_chat ? task.conversation_id : null, conversationId = kept ?? uuidOf(`${id}:${slot}:chat`), selection = await this.choose(userId, task.selection);
    if (!kept) await this.store.create(userId, conversationId, selection, { projectId: task.project_id });
    await this.store.send(userId, conversationId, {
      client_message_id: uuidOf(`${id}:${slot}`), parent_id: this.store.headOf(conversationId), text: task.prompt, files: [], selection, web_search: task.web_search, mode: task.mode,
    }, true);
    if (!kept) await this.store.patch(userId, conversationId, { title: task.name });
    await mutateOwnerState(this.owner, {
      kind: 'chat.task.ran',
      payload: { id },
      prepare: (c) => {
        const held = c.draft.table('chatTasks').get(id), at = new Date();
        if (!held) return null;
        const { time_zone: timezone, ...timing } = held.timing;
        // From now on, not from the last time: what was missed collapses into this run.
        const next = now || held.nextAt !== slot ? {} : held.timing.kind === 'once' ? { nextAt: null, enabled: 0 } : { nextAt: nextOccurrence({ ...timing, timezone }, at) };
        stageUpdate(c, 'chatTasks', id, { lastAt: at.toISOString(), conversationId, ...next });
        return null;
      },
    });
    return { conversationId, userId };
  }
}
