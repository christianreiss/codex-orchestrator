/**
 * Fleet projects as the chat uses them (docs/chat.md, "Projects"). Bodies are in
 * the owner's state, so each read is what an agent wrote last.
 */
import type { Database } from '../../db/client.js';
import type { OwnerRuntime } from '../../control-plane/state/runtime.js';
import type { StateRow } from '../../control-plane/state/catalog.js';
import type { OwnerStateSnapshot } from '../../control-plane/state/store.js';
import { ApiError, ConflictError, ForbiddenError, NotFoundError } from '../../http/errors.js';
import { roleHasCapability } from '../../security/capabilities.js';
import { PROJECTS_ENABLED_FLAG } from '../managed-coco-skill.js';
import { ProjectContentService } from '../project-content.js';
import { decodedLengthFromStored, FILE_MAX_DECODED_BYTES } from '../project-file-encoding.js';
import { ProjectsService } from '../projects.js';
import { isTruthyFlagValue } from '../settings.js';
import type { FileRef, FleetLink, ProjectFile } from './contracts.js';
import { type ChatFileBytes, kindOf, printable, sniff, TEXT_TYPE } from './files.js';
import { INSTRUCTIONS, type Instructions, isInstructions, ProjectStore } from './project-store.js';

export type FleetFile = Readonly<StateRow<'coordProjectFiles'>>;
export const FLEET_FILE_BYTES = FILE_MAX_DECODED_BYTES;

/**
 * A file gets an id like those of the chat's own files, made of its digest and
 * its row: it names one state of the file. So a page drawn or a text taken out
 * under this id stays right, and a change since is noticed. The 8 marks it, the
 * chat's own ids are version 4.
 */
const idOf = ({ id, contentSha256: sha }: FleetFile) => `${sha.slice(0, 8)}-${sha.slice(8, 12)}-8${sha.slice(12, 15)}-8${sha.slice(15, 18)}-${id.toString(16).padStart(12, '0')}`;
const rowOf = (id: string) => (id[14] === '8' ? Number.parseInt(id.slice(24), 16) : 0);

/** A body as the fleet stores it. */
export const encoded = (bytes: Buffer) =>
  bytes.length && sniff(bytes) === TEXT_TYPE ? { content: bytes.toString('utf8'), encoding: 'utf8' } : { content: bytes.toString('base64'), encoding: 'base64' };

/** The slug of the fleet project behind a conversation's project, and whether it has instructions. Null without one. */
export function fleetProjectOf(state: OwnerStateSnapshot, conversationId: string): { slug: string; instructions: boolean } | null {
  const project = state.table('chatProjects').get(state.table('chatConversations').get(conversationId)?.projectId ?? '');
  const fleet = project?.fleetProjectId && state.table('coordProjects').get(project.fleetProjectId);
  if (!fleet || !isTruthyFlagValue(state.setting(PROJECTS_ENABLED_FLAG))) return null;
  return { slug: fleet.slug, instructions: state.table('coordProjectFiles').by('projectId', fleet.id).some((file) => isInstructions(file.storedName)) };
}

export class FleetProjects {
  readonly content: ProjectContentService;
  /** What the bytes are, by the row they were looked at in. */
  private readonly types = new WeakMap<FleetFile, string>();
  constructor(
    db: Database,
    private readonly owner: OwnerRuntime,
  ) {
    this.content = new ProjectContentService(db, new ProjectsService(db));
  }
  private get state(): OwnerStateSnapshot {
    return this.owner.state.snapshot();
  }
  /** As in the console: the module is on, and the user has the capability. */
  may(userId: number, capability: 'projects.read' | 'projects.manage'): boolean {
    const state = this.state;
    return isTruthyFlagValue(state.setting(PROJECTS_ENABLED_FLAG)) && roleHasCapability(state.table('adminUsers').get(userId)?.accessLevel ?? '', capability);
  }
  link(userId: number, id: number): FleetLink {
    if (!this.may(userId, 'projects.read')) return { slug: null, title: null, state: 'off' };
    const project = this.state.table('coordProjects').get(id);
    if (!project) return { slug: null, title: null, state: 'missing' };
    const { title, name } = (project.aboutJson ?? {}) as { title?: unknown; name?: unknown };
    return { slug: project.slug, title: [title, name].find((text): text is string => typeof text === 'string' && !!text.trim()) ?? null, state: project.archivedAt ? 'archived' : 'connected' };
  }
  /** Oldest change first. */
  files(projectId: number): FleetFile[] {
    return [...this.state.table('coordProjectFiles').by('projectId', projectId)].sort((a, b) => a.updatedAt.localeCompare(b.updatedAt) || a.id - b.id);
  }
  bytes(row: FleetFile): Buffer {
    return Buffer.from(this.state.content('coordProjectFiles', row.id, 'content') ?? '', row.contentEncoding === 'base64' ? 'base64' : 'utf8');
  }
  view(row: FleetFile): ProjectFile {
    let type = this.types.get(row);
    if (!type) this.types.set(row, (type = row.contentEncoding === 'base64' ? sniff(this.bytes(row), row.storedName) : TEXT_TYPE));
    return {
      id: idOf(row), name: printable(row.storedName), media_type: type, kind: kindOf(row.storedName, type), size_bytes: decodedLengthFromStored(Number(row.sizeBytes ?? 0), String(row.contentTail ?? ''), row.contentEncoding),
      updated_at: row.updatedAt, host: (row.sourceHostId && this.state.hosts.get(row.sourceHostId)?.fqdn) || null,
    };
  }
  /** The file an id names, while it is in that state. */
  row(id: string): FleetFile | undefined {
    const row = this.state.table('coordProjectFiles').get(rowOf(id));
    return row && idOf(row) === id ? row : undefined;
  }
  /** For `ChatFileBytes`. A file that changed since it was listed gives its newest state: a turn wants that, not a gap. */
  read(id: string): Buffer | null {
    const row = this.state.table('coordProjectFiles').get(rowOf(id));
    return row ? this.bytes(row) : null;
  }
  /** Of all files the chat may have taken a text out of. */
  ids(): string[] {
    const connected = new Set(this.state.table('chatProjects').all().flatMap((project) => project.fleetProjectId ?? []));
    return [...connected].flatMap((id) => this.files(id)).map(idOf);
  }
  /** A file this user may open: it belongs to a fleet project one of their chat projects is connected to. */
  file(userId: number, id: string): ProjectFile | null {
    const row = this.row(id);
    if (!row || !this.may(userId, 'projects.read') || !this.state.table('chatProjects').by('userId', userId).some((project) => project.fleetProjectId === row.projectId)) return null;
    return this.view(row);
  }
}

/** In a fleet project. One that is gone or out of reach is empty, and refuses to be written. */
export class FleetStore extends ProjectStore {
  constructor(
    private readonly fleet: FleetProjects,
    bytes: ChatFileBytes,
    private readonly userId: number,
    private readonly id: number,
  ) {
    super(bytes);
  }
  get link(): FleetLink {
    return this.fleet.link(this.userId, this.id);
  }
  get writable(): boolean {
    return this.link.slug !== null && this.fleet.may(this.userId, 'projects.manage');
  }
  private rows(): FleetFile[] {
    return this.link.slug === null ? [] : this.fleet.files(this.id);
  }
  /** The slug to write to. */
  private slug(): string {
    const { slug, state } = this.link;
    if (state === 'missing') throw new ConflictError('The fleet project of this project was deleted. Disconnect it first.', 'chat_project_fleet_gone');
    if (slug === null || !this.writable) throw new ForbiddenError('You may not change projects of the fleet');
    return slug;
  }
  async files(): Promise<ProjectFile[]> {
    return this.rows().filter((row) => !isInstructions(row.storedName)).map((row) => this.fleet.view(row));
  }
  async instructions(): Promise<Instructions> {
    const row = this.rows().find((file) => isInstructions(file.storedName));
    return { text: row ? this.fleet.bytes(row).toString('utf8') : '', version: row?.contentSha256 ?? '' };
  }
  async drop(id: string): Promise<void> {
    const slug = this.slug(), row = this.fleet.row(id);
    if (row?.projectId !== this.id) throw new NotFoundError('This file has changed or is gone');
    await this.fleet.content.deleteFile(slug, row.id, null, row.contentSha256).catch(late(row.storedName));
  }
  protected async write(name: string, bytes: Buffer, old: ProjectFile | undefined): Promise<FileRef> {
    if (bytes.length > FLEET_FILE_BYTES) throw new ConflictError(`${name} is larger than 4 MiB. That is the most a file shared with agents may have.`, 'chat_project_file_size');
    await this.put(name, bytes, old && this.fleet.row(old.id));
    return (await this.files()).find((file) => file.name === (old?.name ?? name))!;
  }
  protected async writeInstructions(text: string, version: string): Promise<void> {
    const row = this.rows().find((file) => isInstructions(file.storedName));
    await this.put(INSTRUCTIONS, Buffer.from(text), row?.contentSha256 === version ? row : undefined);
  }
  /** Over exactly this state of the file, or as a new one. */
  private async put(name: string, bytes: Buffer, over: FleetFile | undefined): Promise<void> {
    await this.fleet.content
      .upsertFile(this.slug(), { stored_name: over?.storedName ?? name, ...encoded(bytes), description: over?.description, mime_type: over?.mimeType, expected_sha256: over?.contentSha256 ?? '' })
      .catch(late(name));
  }
}
/** An agent was faster. */
const late = (name: string) => (error: unknown): never => {
  if (error instanceof ApiError && error.code.startsWith('project_file_')) throw new ConflictError(`${name} has changed meanwhile`, 'chat_project_changed');
  throw error;
};
