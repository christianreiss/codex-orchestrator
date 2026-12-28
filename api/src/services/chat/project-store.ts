/**
 * Where a chat project keeps its files and instructions (docs/chat.md,
 * "Projects"): with the chat, sealed for its user, or in a fleet project
 * (`fleet-store.ts`), which the agents read and write too. The rest of the chat
 * uses this one class and does not ask which of the two it has.
 */
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { mutateOwnerState } from '../../control-plane/state/runtime.js';
import { stageUpdate } from '../../control-plane/state/rows.js';
import type { Database } from '../../db/client.js';
import { chatProjects } from '../../db/schema.js';
import { ConflictError, NotFoundError, ValidationError } from '../../http/errors.js';
import { sha256Hex } from '../../security/hash.js';
import type { Keyring } from '../../security/keyring.js';
import { INSTRUCTIONS_CHARS, PROJECT_BYTES, type FileRef, type FleetLink, type ProjectFile } from './contracts.js';
import { type ChatFileBytes, kindOf, printable, sniff } from './files.js';
import { seal, unseal } from './sealed.js';
import type { ChatStore } from './store.js';

/** The file whose text is the instructions of a project, wherever it is kept. */
export const INSTRUCTIONS = 'INSTRUCTIONS.md';
export interface Instructions {
  text: string;
  /** Names this state; '' while there are none. */
  version: string;
}

const letters = new Intl.Collator('en', { sensitivity: 'base' });
/** Two spellings the fleet's own unique name would not tell apart. */
export const sameName = (a: string, b: string) => letters.compare(a, b) === 0;
export const isInstructions = (name: string) => sameName(name, INSTRUCTIONS);
/** A name in a project; unlike a file of a conversation it may be a path. */
export const projectName = (value: string) => printable(value.replaceAll('\\', '/')).split('/').filter((part) => part && part !== '.' && part !== '..').join('/').slice(0, 200) || 'file';
const taken = (name: string, id: string, expected: string) =>
  new ConflictError(expected ? `${name} has changed meanwhile` : `${name} is in the project already`, 'chat_project_file_exists', { file: { id, name } });

export abstract class ProjectStore {
  constructor(protected readonly bytes: ChatFileBytes) {}
  /** The fleet project behind it, which agents read and write too; null for a private one. */
  abstract get link(): FleetLink | null;
  /** Whether this user may change what it holds. */
  abstract get writable(): boolean;
  /** Oldest first, without the instructions. */
  abstract files(): Promise<ProjectFile[]>;
  abstract instructions(): Promise<Instructions>;
  abstract drop(id: string): Promise<void>;
  protected abstract write(name: string, bytes: Buffer, old: ProjectFile | undefined): Promise<FileRef>;
  /** `version` is the state the text replaces. */
  protected abstract writeInstructions(text: string, version: string): Promise<void>;

  /** Refused when the instructions are no longer at `base`. What they say already is a success, so a repeat is one. */
  async instruct(text: string, base: string): Promise<void> {
    if (text.length > INSTRUCTIONS_CHARS) throw new ValidationError(`Instructions hold at most ${INSTRUCTIONS_CHARS.toLocaleString('en-US')} characters`);
    const now = await this.instructions();
    if (now.text === text) return;
    if (now.version !== base) throw new ConflictError('The instructions have changed meanwhile', 'chat_project_changed', { instructions: now.text, instructions_version: now.version });
    await this.writeInstructions(text, base);
  }
  /**
   * Keeps a file under this name. Another one that stands there is replaced only
   * when `replaces` names it (`at`). Null: the text became the instructions.
   */
  async save(value: string, bytes: Buffer, replaces = ''): Promise<FileRef | null> {
    const name = projectName(value);
    if (isInstructions(name)) {
      const text = bytes.toString('utf8'), now = await this.instructions();
      if (now.version && now.version !== replaces && now.text !== text) throw taken(name, now.version, replaces);
      await this.instruct(text, now.version);
      return null;
    }
    if (!bytes.length) throw new ValidationError('The file is empty');
    const old = await this.named(name);
    if (old && (await this.bytes.read(old.id)).equals(bytes)) return old;
    if (old && old.id !== replaces) throw taken(name, old.id, replaces);
    return this.write(name, bytes, old);
  }
  /** What stands under a name now, as `replaces` takes it; '' for nothing. */
  async at(value: string): Promise<string> {
    const name = projectName(value);
    return isInstructions(name) ? (await this.instructions()).version : ((await this.named(name))?.id ?? '');
  }
  private async named(name: string): Promise<ProjectFile | undefined> {
    return (await this.files()).find((file) => sameName(file.name, name));
  }
}

/** With the chat: only its user sees it, and nothing of it is readable in the database. */
export class PrivateStore extends ProjectStore {
  constructor(
    private readonly db: Database,
    private readonly keyring: Keyring,
    private readonly chat: ChatStore,
    bytes: ChatFileBytes,
    private readonly userId: number,
    private readonly id: string,
  ) {
    super(bytes);
  }
  readonly link = null;
  readonly writable = true;
  files(): Promise<ProjectFile[]> {
    return this.chat.projectFiles(this.userId, this.id);
  }
  async instructions(): Promise<Instructions> {
    const [row] = await this.db.select({ sealed: chatProjects.instructionsEnc }).from(chatProjects).where(eq(chatProjects.id, this.id)).limit(1);
    const text = row ? unseal<string>(row.sealed, this.keyring) : '';
    return { text, version: text && sha256Hex(text) };
  }
  async drop(id: string): Promise<void> {
    await this.chat.dropProjectFile(this.userId, this.id, id);
    await this.bytes.remove([id]);
  }
  protected async write(name: string, bytes: Buffer, old: ProjectFile | undefined): Promise<FileRef> {
    const media_type = sniff(bytes, name), file: FileRef = { id: randomUUID(), name, media_type, size_bytes: bytes.length, kind: kindOf(name, media_type) };
    await this.bytes.write(file.id, bytes);
    try {
      await this.chat.addFile(this.userId, file, null, PROJECT_BYTES, this.id);
    } catch (error) {
      await this.bytes.remove([file.id]);
      throw error;
    }
    if (old) await this.drop(old.id);
    return file;
  }
  protected async writeInstructions(text: string): Promise<void> {
    await mutateOwnerState(this.chat.owner, {
      kind: 'chat.project.instruct',
      payload: { userId: this.userId, id: this.id },
      prepare: (c) => {
        // Connected in this moment: its instructions are somewhere else now.
        if (c.draft.table('chatProjects').get(this.id)?.fleetProjectId !== null) throw new NotFoundError('Project not found');
        stageUpdate(c, 'chatProjects', this.id, { instructionsEnc: seal(text, this.keyring), updatedAt: new Date().toISOString() });
        return null;
      },
    });
  }
}
