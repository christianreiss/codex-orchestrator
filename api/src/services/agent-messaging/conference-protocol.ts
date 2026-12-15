
import { type AgentBusConference, type AgentBusMessage } from '../../db/schema.js';
import type { OwnerStateSnapshot } from '../../control-plane/state/store.js';
import type { OwnerMutationContext } from '../../control-plane/state/runtime.js';
import { stageUpdate } from '../../control-plane/state/rows.js';
import { ConflictError } from '../../http/errors.js';
import { isoOffsetSeconds } from '../../util/timestamp.js';
import {
  AGENT_MESSAGING_MAX_TTL_SECONDS,
} from './constants.js';
import { sha256Hex } from '../../security/hash.js';

/**
 * The wire envelope: `CONF/1 <VERB> k=v ...` on the first line, free text below.
 *
 * Composed server-side so the conference id always travels with the message. A
 * relay-woken member is a fresh process whose entire context is the prompt it
 * was booted with -- if the id were left to the sender to remember to include,
 * a headless participant would have no way to call `agent_conf_join` and answer.
 *
 * Values are sanitised to a single line: the header is exactly the first line,
 * so a newline smuggled into a topic would push the body up into the header and
 * change how a peer parses the whole message.
 */
export function conferenceEnvelope(
  verb: string,
  headers: Record<string, string | number | null | undefined>,
  body: string,
): string {
  const parts = [`CONF/1 ${verb}`];
  for (const [key, value] of Object.entries(headers)) {
    if (value === null || value === undefined || value === '') continue;
    parts.push(`${key}=${String(value).replace(/[\r\n]+/g, ' ').trim()}`);
  }
  const header = parts.join(' ');
  const text = body.trim();
  return text ? `${header}\n${text}` : header;
}

/**
 * The rendezvous key of an open-or-join room: who may converge on it and on what.
 *
 * `identity` is the caller's `repositoryIdentity` -- the same repository identity
 * that decides which project scope room a session belongs to -- so only agents
 * working in the same repository (or, with no repository remote, on the same host
 * and checkout or directory) can find each other. The topic must already be
 * normalized with `normalizeConferenceTopicKey`. Hashed to a fixed width so the
 * unique index never depends on topic length, and so the key reveals nothing.
 */
export function conferenceRendezvousKey(identity: string, topicKey: string): string {
  return sha256Hex(`conference-rendezvous/v1\0${identity}\0${topicKey}`);
}

export function conferenceInviteBody(conference: AgentBusConference, note: string): string {
  const lines = [
    `You are invited to a conference chaired by another agent.`,
    conference.topic ? `Topic: ${conference.topic}` : null,
    conference.purpose ? `Purpose: ${conference.purpose}` : null,
    '',
    `To accept, call agent_conf_join with conference_id="${conference.id}" and a short purpose`,
    `describing what you bring. The chair runs the room: it dispatches tasks and adjourns.`,
    `Reply to this message to decline.`,
    note ? `\n${note}` : null,
  ];
  return lines.filter((line) => line !== null).join('\n');
}

/**
 * A conference message must not outlive the room it belongs to, and must still
 * satisfy the bus's own TTL bounds.
 */
export function conferenceMessageExpiry(conference: AgentBusConference, now: string): string {
  const deadline = Date.parse(conference.deadlineAt), start = Date.parse(now);
  if (!Number.isFinite(deadline) || !Number.isFinite(start))
    throw new ConflictError('Invalid conference deadline', 'agent_messaging_conference_expired');
  const maximum = isoOffsetSeconds(AGENT_MESSAGING_MAX_TTL_SECONDS, new Date(start));
  return deadline <= Date.parse(maximum) ? conference.deadlineAt : maximum;
}

/** Admission only: accepted work may still finish and retain its result. */
export function ownedConferenceAdmissionOpen(snapshot: OwnerStateSnapshot, message: Pick<AgentBusMessage, 'id' | 'conversationId' | 'replyToMessageId' | 'kind' | 'workKind' | 'senderAddressId' | 'targetAddressId'>, now: string): boolean {
  const parent = message.replyToMessageId ? snapshot.messages.get(message.replyToMessageId) : undefined;
  if (message.kind === 'reply' && !message.workKind && parent?.workKind && parent.acceptedAt &&
      parent.conversationId === message.conversationId && parent.senderAddressId === message.targetAddressId &&
      parent.targetAddressId === message.senderAddressId) return true;
  const roomOpen = snapshot.table('agentRoomDeliveries').by('messageId', message.id).every(delivery => {
    const event = snapshot.table('agentRoomEvents').get(delivery.eventId);
    const conference = event && snapshot.table('agentBusConferences').get(event.roomId);
    return !conference || Date.parse(conference.deadlineAt) > Date.parse(now);
  });
  return roomOpen && snapshot.table('agentBusConferenceMembers').by('conversationId', message.conversationId).every(member => {
    const conference = snapshot.table('agentBusConferences').get(member.conferenceId);
    return !conference || Date.parse(conference.deadlineAt) > Date.parse(now);
  });
}

/**
 * Member states of an invitation that has not been joined. `declined`: the
 * invitee's relay ran the INVITE turn and answered without joining (a headless
 * turn is over once it answers). `unavailable`: the INVITE can no longer reach
 * the invitee (dead or ambiguous delivery). Both keep the seat like `invited`:
 * the invitee may still join by `conference_id`, and the chair may invite again.
 */
export const CONFERENCE_UNJOINED_STATES: readonly string[] = ['invited', 'declined', 'unavailable'];

/**
 * End a pending invitation when its INVITE settles without a join, so the
 * roster does not show `invited` forever (feedback 97b96eda). `answeredByRelay`
 * is a relay's final reply or completed receipt for the INVITE; a dead or
 * ambiguous INVITE makes the member unavailable whoever reported it. An
 * attached receiver's reply or receipt changes nothing: it may still join.
 */
export function stageConferenceInviteOutcome(
  ctx: OwnerMutationContext,
  message: Pick<AgentBusMessage, 'id' | 'status' | 'conversationId' | 'senderAddressId' | 'targetAddressId'>,
  now: string,
  answeredByRelay: boolean,
): void {
  const state = ['dead', 'ambiguous'].includes(message.status)
    ? 'unavailable'
    : answeredByRelay
      ? 'declined'
      : null;
  if (!state) return;
  const member = ctx.draft
    .table('agentBusConferenceMembers')
    .by('conversationId', message.conversationId)
    .find((m) => m.state === 'invited' && m.addressId === message.targetAddressId);
  const room = member && ctx.draft.table('agentBusConferences').get(member.conferenceId);
  if (!member || !room || message.senderAddressId !== room.ownerAddressId) return;
  // An invited member is sent nothing but its INVITE, so the chair's newest
  // message in this conversation is the INVITE; an older one predates it.
  const newest = ctx.draft
    .table('agentBusMessages')
    .by('conversationId', message.conversationId)
    .filter((m) => m.senderAddressId === room.ownerAddressId && m.targetAddressId === member.addressId)
    .sort((a, b) => b.sequence - a.sequence)[0];
  if (newest?.id !== message.id) return;
  stageUpdate(ctx, 'agentBusConferenceMembers', member.id, { state, updatedAt: now });
}

/** The INVITE whose outcome a `declined` or `unavailable` member reports, for the roster. */
export function conferenceInviteOutcome(
  snapshot: OwnerStateSnapshot,
  member: { state: string; conversationId: string | null; addressId: string; conferenceId: string },
): Record<string, unknown> | null {
  if ((member.state !== 'declined' && member.state !== 'unavailable') || !member.conversationId) return null;
  const room = snapshot.table('agentBusConferences').get(member.conferenceId);
  const invite = snapshot.messages
    .by('conversationId', member.conversationId)
    .filter((m) => m.senderAddressId === room?.ownerAddressId && m.targetAddressId === member.addressId)
    .sort((a, b) => b.sequence - a.sequence)[0];
  return invite
    ? { message_id: invite.id, status: invite.status, error_code: invite.lastErrorCode ?? null }
    : null;
}
