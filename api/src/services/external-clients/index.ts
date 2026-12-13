/**
 * External clients: admin lifecycle, key authentication and the wire envelope
 * (docs/external-clients.md). The messaging itself lives in `bridge.ts`.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { Database } from '../../db/client.js';
import { externalClients, type ExternalClient } from '../../db/schema.js';
import type { Env } from '../../env.js';
import { ConflictError, NotFoundError, ValidationError } from '../../http/errors.js';
import type { Keyring } from '../../security/keyring.js';
import { safeHashEqual } from '../agent-messaging/internals.js';
import type { MessageDelivery } from '../agent-messaging/types.js';
import { nowIso } from '../../util/timestamp.js';
import { wsPublisher } from '../../ws/publisher.js';
import { ENGINE_EXTERNAL } from '../../util/engine.js';
import { repositoryKeyForRemote } from '../agent-messaging/workspace.js';
import { writeExternalClients } from './write.js';
import { ExternalBridge, ExternalCallError, liveLastPoll, stripExternalHeader } from './bridge.js';
import { EXTERNAL_KEY_PREFIX, hashExternalKey, newExternalKey } from './keys.js';
import { setExternalRoomEntry } from './room-index.js';
import { SERVER_ADDRESS_ID } from '../agent-messaging/groups.js';
import {
  isExternalTrust,
  normalizeExternalDescription,
  normalizeExternalName,
  normalizeExternalTrust,
  type ExternalTrust,
} from './normalize.js';

export { ExternalCallError };

export interface ExternalClientView {
  id: string;
  name: string;
  description: string;
  trust: ExternalTrust;
  enabled: boolean;
  key_prefix: string;
  /** SHA-256 repository key of the project view; null = fleet only. */
  project_repository_key: string | null;
  address: string | null;
  last_poll_at: string | null;
  created_at: string;
  updated_at: string;
}

export function externalClientView(row: ExternalClient): ExternalClientView {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    trust: isExternalTrust(row.trust) ? row.trust : 'untrusted',
    enabled: row.enabled === 1,
    key_prefix: row.keyPrefix,
    project_repository_key: row.projectRepositoryKey ?? null,
    address: row.addressId ? `agent:${row.addressId}` : null,
    last_poll_at: row.lastPollAt,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  };
}

export interface CreateExternalClientInput {
  name: unknown;
  description?: unknown;
  trust?: unknown;
  enabled?: unknown;
  /** Git remote of the project whose agents the client may see; null/'' = none. */
  projectRemote?: unknown;
  adminId?: number | null;
}

/**
 * Admin input → stored project view. The remote text is reduced to the same
 * repository key agent workspaces carry and never stored. A local or
 * unparseable remote cannot name a fleet project and is refused.
 */
export function projectRepositoryKey(value: unknown): string | null {
  if (value === undefined || value === null || (typeof value === 'string' && !value.trim())) return null;
  if (typeof value !== 'string') throw new ValidationError('project_remote must be a string', { param: 'project_remote' });
  const key = repositoryKeyForRemote(value);
  if (!key)
    throw new ValidationError('project_remote must be a network Git remote (ssh, https or scp form)', {
      param: 'project_remote',
    });
  return key;
}

export class ExternalClientsService {
  readonly bridge: ExternalBridge;
  constructor(
    private readonly db: Database,
    env: Env,
    keyring: Keyring,
  ) {
    this.bridge = new ExternalBridge(db, env, keyring);
  }

  async list(): Promise<ExternalClientView[]> {
    const rows = await this.db.select().from(externalClients);
    return rows.sort((a, b) => a.name.localeCompare(b.name)).map((row) => this.view(row));
  }

  /** The stored row with the live poll time, which is stored only every few minutes. */
  private view(row: ExternalClient): ExternalClientView {
    return externalClientView({ ...row, lastPollAt: liveLastPoll(this.db, row.id, row.lastPollAt) });
  }

  private async row(id: string): Promise<ExternalClient> {
    const [row] = await this.db.select().from(externalClients).where(eq(externalClients.id, id)).limit(1);
    if (!row) throw new NotFoundError('External client not found', 'external_client_not_found');
    return row;
  }

  async get(id: string): Promise<ExternalClientView> {
    return this.view(await this.row(id));
  }

  /** Create a client. The key is returned once and never stored in the clear. */
  async create(input: CreateExternalClientInput): Promise<{ client: ExternalClientView; key: string }> {
    const { name, key: nameKey } = normalizeExternalName(input.name);
    const key = newExternalKey();
    const now = nowIso();
    const id = randomUUID();
    try {
      await writeExternalClients(this.db, 'external_client.create', { id }, (tx) => tx.insert(externalClients).values({
        id,
        name,
        nameKey,
        description: normalizeExternalDescription(input.description),
        trust: normalizeExternalTrust(input.trust),
        enabled: input.enabled === false ? 0 : 1,
        keyHash: key.hash,
        keyPrefix: key.prefix,
        bridgeSecret: randomBytes(32).toString('hex'),
        createdByAdminId: input.adminId ?? null,
        createdAt: now,
        updatedAt: now,
        disabledAt: input.enabled === false ? now : null,
        projectRepositoryKey: projectRepositoryKey(input.projectRemote),
      }));
    } catch (error) {
      if (isDuplicate(error))
        throw new ConflictError('An external client with this name already exists', 'external_client_name_taken');
      throw error;
    }
    wsPublisher.publish('external_client.changed', { id });
    return { client: await this.get(id), key: key.key };
  }

  async update(
    id: string,
    patch: { name?: unknown; description?: unknown; trust?: unknown; enabled?: unknown; projectRemote?: unknown },
  ): Promise<ExternalClientView> {
    const current = await this.row(id);
    const set: Partial<ExternalClient> = { updatedAt: nowIso() };
    if (patch.name !== undefined) {
      const { name, key } = normalizeExternalName(patch.name);
      set.name = name;
      set.nameKey = key;
    }
    if (patch.description !== undefined) set.description = normalizeExternalDescription(patch.description);
    if (patch.trust !== undefined) set.trust = normalizeExternalTrust(patch.trust);
    if (patch.projectRemote !== undefined) set.projectRepositoryKey = projectRepositoryKey(patch.projectRemote);
    if (patch.enabled !== undefined) {
      set.enabled = patch.enabled ? 1 : 0;
      set.disabledAt = patch.enabled ? null : nowIso();
    }
    try {
      await writeExternalClients(this.db, 'external_client.update', { id }, (tx) =>
        tx.update(externalClients).set(set).where(eq(externalClients.id, id)),
      );
    } catch (error) {
      if (isDuplicate(error))
        throw new ConflictError('An external client with this name already exists', 'external_client_name_taken');
      throw error;
    }
    this.bridge.forget(id);
    if (patch.enabled === false) this.bridge.drop(current.id);
    // Room seats follow the row at once: a cleared view or a disabled client loses them now.
    setExternalRoomEntry(await this.row(id));
    // The reserved name follows the row: a disabled client frees it, a renamed one
    // takes the new name on its next registration.
    if ((patch.enabled === false && current.enabled === 1) || (set.name !== undefined && set.name !== current.name))
      await this.bridge.releaseName(current);
    wsPublisher.publish('external_client.changed', { id });
    return this.get(id);
  }

  /** Replace the key; the old one stops working at once. */
  async rotateKey(id: string): Promise<{ client: ExternalClientView; key: string }> {
    await this.row(id);
    const key = newExternalKey();
    await writeExternalClients(this.db, 'external_client.rotate_key', { id }, (tx) =>
      tx
        .update(externalClients)
        .set({ keyHash: key.hash, keyPrefix: key.prefix, updatedAt: nowIso() })
        .where(eq(externalClients.id, id)),
    );
    this.bridge.drop(id);
    wsPublisher.publish('external_client.changed', { id });
    return { client: await this.get(id), key: key.key };
  }

  async remove(id: string): Promise<void> {
    const current = await this.row(id);
    this.bridge.drop(id);
    await this.bridge.releaseName(current);
    setExternalRoomEntry(null, id);
    await writeExternalClients(this.db, 'external_client.delete', { id }, (tx) =>
      tx.delete(externalClients).where(eq(externalClients.id, id)),
    );
    this.bridge.forgetPolls(id);
    wsPublisher.publish('external_client.changed', { id });
  }

  /**
   * Resolve a bearer key. Distinguishes an unknown key from a disabled client so
   * the adapter can tell a terminal failure from a typo.
   */
  async authenticate(bearer: string | null): Promise<ExternalClient> {
    if (!bearer || !bearer.startsWith(EXTERNAL_KEY_PREFIX))
      throw new ExternalCallError(401, 'key_invalid', 'Unknown client key');
    const hash = hashExternalKey(bearer);
    const [row] = await this.db.select().from(externalClients).where(eq(externalClients.keyHash, hash)).limit(1);
    if (!row || !safeHashEqual(row.keyHash, hash))
      throw new ExternalCallError(401, 'key_invalid', 'Unknown client key');
    if (row.enabled !== 1) throw new ExternalCallError(403, 'client_disabled', 'This client is disabled');
    return row;
  }

  /** The wire envelope of one delivery (docs/external-clients.md → Envelope). */
  async envelope(delivery: MessageDelivery): Promise<Record<string, unknown>> {
    const sender = delivery.sender as { id?: string; address?: string; name?: string | null; alias?: string | null; engine?: string };
    let name = sender.name ?? sender.alias ?? null;
    let description = '';
    let trust: ExternalTrust = 'peer';
    if (sender.engine === ENGINE_EXTERNAL && sender.id) {
      const [row] = await this.db.select().from(externalClients).where(eq(externalClients.addressId, sender.id)).limit(1);
      if (row) {
        name = row.name;
        description = row.description;
        trust = isExternalTrust(row.trust) ? row.trust : 'untrusted';
      } else {
        trust = 'untrusted';
      }
    }
    const round = sender.id === SERVER_ADDRESS_ID ? parseRoomRequest(delivery.content) : null;
    const work = Boolean(delivery.work_kind) || ['request', 'task'].includes(delivery.kind);
    const kind = delivery.kind === 'reply' ? 'reply' : delivery.kind === 'publication' ? 'publication' : 'message';
    if (round)
      // An operator round in a shared room: answered with POST /rooms/send, reply_to=event_id.
      return {
        message_id: delivery.message_id,
        attempt: delivery.attempts,
        conversation_id: delivery.conversation_id,
        sequence: delivery.sequence,
        kind: 'room_request',
        reply_to: null,
        work_id: null,
        expects_reply: false,
        delivery_class: delivery.delivery_class ?? 'coordination',
        created_at: (delivery as { created_at?: string }).created_at ?? null,
        expires_at: delivery.expires_at,
        server_time: nowIso(),
        sender: { address: sender.address ?? null, name: oneLineOrNull(name), engine: sender.engine ?? null, description: '', trust: 'peer' },
        room_id: round.roomId,
        event_id: round.eventId,
        author: oneLineOrNull(round.author),
        content: round.content,
      };
    return {
      message_id: delivery.message_id,
      attempt: delivery.attempts,
      conversation_id: delivery.conversation_id,
      sequence: delivery.sequence,
      kind,
      reply_to: delivery.reply_to_message_id,
      work_id: work ? delivery.message_id : (delivery.related_work_id ?? null),
      expects_reply: work || delivery.delivery_class === 'coordination',
      delivery_class: delivery.delivery_class ?? 'information',
      created_at: (delivery as { created_at?: string }).created_at ?? null,
      expires_at: delivery.expires_at,
      server_time: nowIso(),
      sender: {
        address: sender.address ?? null,
        name: oneLineOrNull(name),
        engine: sender.engine ?? null,
        description,
        trust,
      },
      content: sender.engine === ENGINE_EXTERNAL ? stripExternalHeader(delivery.content) : delivery.content,
    };
  }
}

/**
 * `ROOM_CHAT/1 room_id=… event_id=…` notice (agent-room-chat/owned.ts): first line
 * names the room and event, last line is the round's JSON (`author`, `content`).
 * The middle is wrapper guidance about MCP tools an external client does not have.
 */
export function parseRoomRequest(
  content: string,
): { roomId: string; eventId: string; author: string | null; content: string } | null {
  const head = /^ROOM_CHAT\/1 room_id=([0-9a-f-]{36}) event_id=([0-9a-f-]{36})\n/i.exec(content);
  if (!head) return null;
  const last = content.slice(content.lastIndexOf('\n') + 1);
  let body: { author?: unknown; content?: unknown } = {};
  try {
    body = JSON.parse(last) as typeof body;
  } catch {
    /* A malformed tail still names the room and event. */
  }
  return {
    roomId: head[1]!,
    eventId: head[2]!,
    author: typeof body.author === 'string' ? body.author : null,
    content: typeof body.content === 'string' ? body.content : '',
  };
}

/** Drizzle wraps the driver error; the duplicate-key code sits on the cause chain. */
function isDuplicate(error: unknown): boolean {
  for (let e: unknown = error, depth = 0; e && depth < 5; e = (e as { cause?: unknown }).cause, depth++)
    if ((e as { code?: string }).code === 'ER_DUP_ENTRY') return true;
  return false;
}

function oneLineOrNull(value: string | null | undefined): string | null {
  const text = String(value ?? '').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').replace(/\s+/g, ' ').trim();
  return text ? text.slice(0, 96) : null;
}
