/**
 * Connects a chat project to a fleet project and back (docs/chat.md,
 * "Projects"). Connecting is one transaction: either the fleet project has
 * everything and the chat's own copy is gone, or nothing happened. Both can be
 * repeated.
 */
import { randomUUID } from 'node:crypto';
import { mutateOwnerState, type OwnerMutationContext, type OwnerRuntime } from '../../control-plane/state/runtime.js';
import { stageDelete, stageUpdate } from '../../control-plane/state/rows.js';
import { chatFiles } from '../../db/schema.js';
import { ConflictError, ForbiddenError, NotFoundError } from '../../http/errors.js';
import type { Keyring } from '../../security/keyring.js';
import { wsPublisher } from '../../ws/publisher.js';
import { stageProjectFile, stageProjectInsert } from '../project-mutations.js';
import { checkProjectFile, consoleValue, type ProjectFileInput } from '../project-rules.js';
import type { ChatFileBytes } from './files.js';
import { encoded, FLEET_FILE_BYTES } from './fleet-store.js';
import { INSTRUCTIONS, sameName } from './project-store.js';
import type { ChatProjects } from './projects.js';
import { seal } from './sealed.js';

/** Bodies of fleet projects are held in memory, so a project does not bring just any amount. */
const MOVE_BYTES = 50 * 1024 * 1024;
export type Target = { slug: string } | { create: true };
/** A file whose name was taken there by another one. */
export interface Renamed {
  from: string;
  to: string;
}

const slugOf = (name: string) => name.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64) || 'project';
/** `name` itself, or the first of name-2, name-3 … nobody has. */
function free(name: string, taken: (name: string) => boolean, numbered: (count: number) => string): string {
  for (let count = 1, next = name; ; next = numbered(++count)) if (!taken(next)) return next;
}
function freeFile(name: string, names: readonly string[]): string {
  const dot = name.lastIndexOf('.'), at = dot > name.lastIndexOf('/') + 1 ? dot : name.length;
  return free(name, (next) => names.some((other) => sameName(other, next)), (count) => `${name.slice(0, at)} (chat${count > 2 ? ` ${count - 1}` : ''})${name.slice(at)}`);
}

export class ProjectConnection {
  constructor(
    private readonly keyring: Keyring,
    private readonly owner: OwnerRuntime,
    private readonly bytes: ChatFileBytes,
    private readonly projects: ChatProjects,
  ) {}

  /** Whether this user is offered it. */
  offered(userId: number): boolean {
    return this.projects.fleet.may(userId, 'projects.read') && this.projects.fleet.may(userId, 'projects.manage');
  }

  /**
   * Moves the project's files and instructions into a fleet project, which has
   * them from now on. What is there stays: a file with a taken name comes under
   * another one, and one that says the same is not moved twice.
   */
  async connect(userId: number, id: string, target: Target): Promise<Renamed[]> {
    if (!this.offered(userId)) throw new ForbiddenError('You may not change projects of the fleet');
    const project = await this.projects.get(userId, id);
    if (project.fleet) return this.again(project.fleet.slug, target);
    const store = this.projects.store(userId, id), files = await store.files(), moved: ProjectFileInput[] = [];
    const large = files.find((file) => file.size_bytes > FLEET_FILE_BYTES);
    if (large) throw new ConflictError(`${large.name} is larger than 4 MiB. That is the most a file shared with agents may have.`, 'chat_project_file_size');
    if (files.reduce((sum, file) => sum + file.size_bytes, 0) > MOVE_BYTES) throw new ConflictError('The files of this project are larger than 50 MiB together. That is the most that can move.', 'chat_project_file_size');
    const input = (name: string, bytes: Buffer) => consoleValue(checkProjectFile({ stored_name: name, ...encoded(bytes) }));
    if (project.instructions) moved.push(input(INSTRUCTIONS, Buffer.from(project.instructions)));
    for (const file of files) moved.push(input(file.name, await this.bytes.read(file.id)));

    let renamed: Renamed[] = [], slug = '';
    await mutateOwnerState(this.owner, {
      kind: 'chat.project.connect',
      payload: { userId, id },
      prepare: (c) => {
        renamed = [];
        const row = c.draft.table('chatProjects').get(id);
        if (row?.fleetProjectId !== null) throw new ConflictError('The project was connected meanwhile', 'chat_project_connected');
        const own = c.draft.table('chatFiles').by('userId', userId).filter((file) => file.projectId === id);
        if (own.length !== files.length || own.some((file) => !files.some((known) => known.id === file.id))) throw new ConflictError('The files of the project changed meanwhile. Try again.', 'chat_project_changed');
        const fleet = this.target(c, target, project.name);
        slug = fleet.slug;
        // The id of a new project is known once its row is written.
        c.write(async () => {
          renamed = place(c, fleet.id(), moved);
          stageUpdate(c, 'chatProjects', id, { fleetProjectId: fleet.id(), instructionsEnc: seal('', this.keyring), updatedAt: new Date().toISOString() });
          for (const file of own) stageDelete(c, 'chatFiles', file.id);
        });
        return null;
      },
    });
    await this.bytes.remove(files.map((file) => file.id));
    if ('create' in target) wsPublisher.publish('project.created', { slug });
    wsPublisher.publish('project.changed', { slug });
    return renamed;
  }
  /** A repeat of what is done already. */
  private again(slug: string | null, target: Target): Renamed[] {
    if ('create' in target || target.slug === slug) return [];
    throw new ConflictError('This project is connected already. Disconnect it first.', 'chat_project_connected');
  }
  private target(c: OwnerMutationContext, target: Target, name: string): { slug: string; id(): number } {
    const all = c.draft.table('coordProjects');
    if ('slug' in target) {
      const [found] = all.by('slug', target.slug);
      if (!found) throw new NotFoundError('There is no such project', 'project_not_found');
      return { slug: found.slug, id: () => found.id };
    }
    const base = slugOf(name), slugs = new Set(all.all().map((project) => project.slug.toLowerCase()));
    const slug = free(base, (next) => slugs.has(next), (count) => `${base}-${count}`);
    const { inserted } = stageProjectInsert(c, { slug, about: { title: name }, roster: '' }, null, () => new ConflictError('Project already exists', 'project_slug_taken'));
    return { slug, id: () => inserted.id };
  }

  /**
   * Copies files and instructions back into the chat and leaves the fleet
   * project alone. One that was deleted leaves nothing to copy.
   */
  async disconnect(userId: number, id: string): Promise<void> {
    const store = this.projects.store(userId, id);
    if (!store.link) return;
    if (store.link.state === 'off') throw new ForbiddenError('Projects of the fleet are off or not yours to read, so nothing could be copied back');
    const { text } = await store.instructions(), now = new Date().toISOString(), rows: Array<typeof chatFiles.$inferSelect> = [];
    try {
      for (const file of await store.files()) {
        if (!file.size_bytes) continue;
        const row = { id: randomUUID(), userId, conversationId: null, projectId: id, nameEnc: seal(file.name, this.keyring), mediaType: file.media_type, sizeBytes: file.size_bytes, createdAt: file.updated_at };
        rows.push(row);
        await this.bytes.write(row.id, await this.bytes.read(file.id));
      }
      await mutateOwnerState(this.owner, {
        kind: 'chat.project.disconnect',
        payload: { userId, id },
        prepare: (c) => {
          const row = c.draft.table('chatProjects').get(id);
          if (!row) throw new NotFoundError('Project not found');
          if (row.fleetProjectId === null) throw new ConflictError('The project was disconnected meanwhile', 'chat_project_changed');
          stageUpdate(c, 'chatProjects', id, { fleetProjectId: null, instructionsEnc: seal(text, this.keyring), updatedAt: now });
          for (const file of rows) c.draft.upsert('chatFiles', file);
          if (rows.length) c.write((tx) => tx.insert(chatFiles).values(rows));
          return null;
        },
      });
    } catch (error) {
      await this.bytes.remove(rows.map((row) => row.id));
      throw error;
    }
  }
}

/** Puts the files beside those a fleet project has. An empty one there is nothing to keep. */
function place(c: OwnerMutationContext, projectId: number, files: readonly ProjectFileInput[]): Renamed[] {
  const there = c.draft.table('coordProjectFiles').by('projectId', projectId), names = there.map((file) => file.storedName), renamed: Renamed[] = [];
  for (const file of files) {
    const same = there.find((other) => sameName(other.storedName, file.storedName));
    if (same?.contentSha256 === file.sha256) continue;
    const over = Number(same?.sizeBytes) === 0 ? same : undefined, storedName = over?.storedName ?? freeFile(file.storedName, names);
    if (storedName !== file.storedName && !over) renamed.push({ from: file.storedName, to: storedName });
    stageProjectFile(c, projectId, { ...file, storedName }, over, null);
    names.push(storedName);
  }
  return renamed;
}
