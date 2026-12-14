import {ownedMessagingTotalsView} from './owned-totals.js';
import { OwnedMessagingAdmin } from './owned-admin.js';

import { and, desc, eq, inArray, ne, or } from 'drizzle-orm';

import type { Database } from '../../db/client.js';
import { agentBusAddresses, agentBusConversations, agentBusMessages, agentFreshStartGrants, type AgentBusAddress, type AgentBusMessage } from '../../db/schema.js';
import { NotFoundError } from '../../http/errors.js';
import type { Keyring } from '../../security/keyring.js';
import { wsPublisher } from '../../ws/publisher.js';
import type { SettingsService } from '../settings.js';
import { SERVER_ADDRESS_ID } from './groups.js';
import { addressMatchesParticipant, type AdminListFilters } from './participant-filter.js';
import { normalizeUuid } from './normalize.js';
import { normalizeCancelReason } from './owned-cancel.js';
import { messageMetadata } from './views.js';
import { countNeedsFreshStart, needsFreshStartPredicate } from './fresh-start-queue.js';

/**
 * What the operator surface borrows from the bus. Everything here is read or
 * repair; none of it may invent a new way to move a message.
 */
export interface AdminCore {
  readonly db: Database;
  readonly keyring: Keyring;
  readonly settings: SettingsService;
  decodeContent(message: Pick<AgentBusMessage, 'contentEnc'>): string;
  cancelConversationInternal(
    conversationId: string,
    canceledBy: string,
    reason: string,
    participantAddressId?: string,
    participantSessionId?: string,
  ): Promise<Record<string, unknown>>;
  addressMap(ids: string[]): Promise<Map<string, AgentBusAddress>>;
}

export class AgentMessagingAdmin {
  constructor(private readonly core: AdminCore) {}

  async state(): Promise<Record<string, unknown>> {
    return { ...ownedMessagingTotalsView(this.core.db), needs_fresh_start: await countNeedsFreshStart(this.core.db) };
  }

  async setEnabled(enabled: boolean): Promise<Record<string, unknown>> {
    return new OwnedMessagingAdmin(this.core).setEnabled(enabled) as Promise<Record<string,unknown>>;
  }

  async listAdminAddresses(): Promise<Record<string, unknown>> {
    return new OwnedMessagingAdmin(this.core).addresses();
  }

  async setAddressAlias(addressId: string, displayAlias: string | null): Promise<Record<string, unknown>> {
    return new OwnedMessagingAdmin(this.core).alias(addressId,displayAlias) as Promise<Record<string,unknown>>;
  }

  async setAddressEnabled(addressId: string, enabled: boolean): Promise<Record<string, unknown>> {
    return new OwnedMessagingAdmin(this.core).enabled(addressId,enabled) as Promise<Record<string,unknown>>;
  }

  async listAdminConversations(options: { status?: string; limit?: number } & AdminListFilters = {}): Promise<Record<string, unknown>> {
    return new OwnedMessagingAdmin(this.core).conversations(options);
  }

  async listAdminMessages(options: { conversationId?: string; messageId?: string; status?: string; needs?: string; limit?: number } & AdminListFilters = {}): Promise<Record<string, unknown>> {
    return this.adminMessages(options, false);
  }

  /** Address ids whose name, alias, address or id contains `term` (the fleet's address book is small). */
  private async participantAddressIds(term: string): Promise<string[]> {
    const rows = await this.core.db
      .select({ id: agentBusAddresses.id, address: agentBusAddresses.address, launchName: agentBusAddresses.launchName, displayAlias: agentBusAddresses.displayAlias })
      .from(agentBusAddresses);
    return rows.filter((row) => addressMatchesParticipant(row, term)).map((row) => row.id);
  }

  /**
   * The same selection as the listing (newest first, at most 500), each message
   * with its decoded body. Only for the reveal-gated transcript read.
   */
  async readAdminMessages(options: { conversationId?: string; messageId?: string; status?: string; needs?: string; limit?: number } & AdminListFilters): Promise<Record<string, unknown>> {
    return this.adminMessages(options, true);
  }

  private async adminMessages(options: { conversationId?: string; messageId?: string; status?: string; needs?: string; limit?: number } & AdminListFilters, withContent: boolean): Promise<Record<string, unknown>> {
    const limit = Math.max(1, Math.min(500, Math.trunc(options.limit ?? 100)));
    const predicates = [];
    if (options.conversationId) predicates.push(eq(agentBusMessages.conversationId, normalizeUuid(options.conversationId, 'conversation_id')));
    if (options.messageId) {
      const id = normalizeUuid(options.messageId, 'message_id');
      predicates.push(or(eq(agentBusMessages.id, id), eq(agentBusMessages.digestId, id), eq(agentBusMessages.supersededById, id)));
    }
    if (options.status) predicates.push(eq(agentBusMessages.status, options.status));
    if (options.needs === 'fresh_start') predicates.push(needsFreshStartPredicate());
    if (!options.includeService && !options.conversationId && !options.messageId) {
      predicates.push(ne(agentBusMessages.senderAddressId, SERVER_ADDRESS_ID), ne(agentBusMessages.targetAddressId, SERVER_ADDRESS_ID));
    }
    if (options.participant?.trim()) {
      const ids = await this.participantAddressIds(options.participant);
      if (ids.length === 0) return { messages: [] };
      predicates.push(or(inArray(agentBusMessages.senderAddressId, ids), inArray(agentBusMessages.targetAddressId, ids)));
    }
    const rows = predicates.length > 0
      ? await this.core.db.select().from(agentBusMessages).where(and(...predicates)).orderBy(desc(agentBusMessages.createdAt)).limit(limit)
      : await this.core.db.select().from(agentBusMessages).orderBy(desc(agentBusMessages.createdAt)).limit(limit);
    const addresses = await this.core.addressMap(rows.flatMap((row) => [row.senderAddressId, row.targetAddressId]));
    // Which operator actions the server would accept, so the console never offers a refused one.
    const terminal = rows.filter((row) => row.status === 'dead' || row.status === 'ambiguous');
    const conversations = terminal.length
      ? await this.core.db.select({ id: agentBusConversations.id, status: agentBusConversations.status }).from(agentBusConversations).where(inArray(agentBusConversations.id, [...new Set(terminal.map((row) => row.conversationId))]))
      : [];
    const open = new Set(conversations.filter((row) => row.status === 'open').map((row) => row.id));
    const granted = new Set(
      terminal.length
        ? (await this.core.db.select({ id: agentFreshStartGrants.messageId }).from(agentFreshStartGrants).where(inArray(agentFreshStartGrants.messageId, terminal.map((row) => row.id)))).map((row) => row.id)
        : [],
    );
    return {
      messages: rows.map((row) => ({
        ...messageMetadata(row, addresses.get(row.senderAddressId), addresses.get(row.targetAddressId)),
        redrivable:
          (row.status === 'dead' || row.status === 'ambiguous') &&
          !['digest', 'presence_notice', 'schedule'].includes(row.kind) &&
          !row.connectorGrantId &&
          open.has(row.conversationId),
        needs_fresh_start:
          (row.status === 'dead' || row.status === 'ambiguous') &&
          row.lastErrorCode === 'native_transcript_missing' &&
          !!row.workKind &&
          row.kind !== 'schedule' &&
          !granted.has(row.id),
        ...(withContent ? { content: this.core.decodeContent(row) } : {}),
      })),
    };
  }

  async revealMessage(messageId: string): Promise<Record<string, unknown>> {
    const id = normalizeUuid(messageId, 'message_id');
    const rows = await this.core.db.select().from(agentBusMessages).where(eq(agentBusMessages.id, id)).limit(1);
    const message = rows[0];
    if (!message) throw new NotFoundError('Message not found', 'agent_messaging_message_not_found');
    return { message_id: id, content: this.core.decodeContent(message) };
  }

  async adminCancelConversation(conversationId: string, reason?: string | null): Promise<Record<string, unknown>> {
    const id = normalizeUuid(conversationId, 'conversation_id');
    const result = await this.core.cancelConversationInternal(
      id,
      'admin',
      normalizeCancelReason(reason, 'Canceled by administrator'),
    );
    wsPublisher.publish('agent_messaging.conversation.changed', { conversation_id: id, status: 'canceled' });
    return result;
  }

  async redriveMessage(messageId: string): Promise<Record<string, unknown>> {
    return new OwnedMessagingAdmin(this.core).redrive(messageId) as Promise<Record<string,unknown>>;
  }
}
