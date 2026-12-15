import { eq } from 'drizzle-orm';
import type { Database } from '../../db/client.js';
import { agentBusMessages } from '../../db/schema.js';
import { ConflictError, NotFoundError, ValidationError } from '../../http/errors.js';
import type { Json } from '../../control-plane/commands.js';
import { mutateOwnerState, type OwnerRuntime } from '../../control-plane/state/runtime.js';
import type { OwnerStateSnapshot } from '../../control-plane/state/store.js';
import { ownedBridge } from '../../control-plane/state/messaging.js';
import { stageUpdate } from '../../control-plane/state/rows.js';
import { adminAudit } from '../../control-plane/state/admin.js';
import { stageProcessedWorkEdge, workResultNoticeKey } from '../agent-supervisor/dependencies.js';
import { wsPublisher } from '../../ws/publisher.js';
import { normalizeUuid } from './normalize.js';
import { SERVER_ADDRESS_ID } from './groups.js';
import type { OwnedMessage } from './owned-delivery.js';

/** `last_error_code` of a delivery its recipient settled with `agent_processed`. */
export const RECIPIENT_PROCESSED = 'recipient_processed';

function boundAddress(snapshot: OwnerStateSnapshot, sessionId: string, token: string, generation?: number) {
  const session = ownedBridge(
    snapshot,
    sessionId,
    token,
    generation === undefined ? {} : { generation },
  ).session;
  const address = session.agentBusAddressId ? snapshot.addresses.get(session.agentBusAddressId) : undefined;
  if (!session.agentBusAddressId)
    throw new ConflictError('Agent session has no messaging address', 'agent_messaging_address_missing');
  if (
    !address ||
    address.currentSessionId !== session.id ||
    address.bindingGeneration !== session.bindingGeneration
  )
    throw new ConflictError('Agent address binding changed', 'agent_messaging_binding_stale');
  return { session, address };
}

/** No receiver holds it and no native turn has seen it. */
const untouched = (row: OwnedMessage) =>
  !row.leaseOwner && !row.claimId && !row.acceptedAt && !row.presentedAt && !row.ambiguousAt;

/**
 * The requester's explicit, audited statement that it has read and handled the
 * durable result of one work message (feedback b42fd40d, operator decision
 * 2026-12-15). Reading never acknowledges anything; this does, and only for
 * that work: its replies to the requester and the SUPERVISOR result notice that
 * are still waiting for a native presentation are settled as completed instead
 * of waking the session one by one. Every other delivery, including questions
 * the worker sent with `agent_send`, keeps its normal path. Requires a durable
 * result: no reply can follow one, so nothing unread is ever settled. Settling
 * nothing twice is the idempotent replay.
 */
export async function processedOwnedWork(
  db: Database,
  runtime: OwnerRuntime,
  sessionId: string,
  token: string,
  messageId: string,
): Promise<Record<string, unknown>> {
  const id = normalizeUuid(messageId, 'message_id');
  runtime.assertOwner();
  const first = boundAddress(runtime.state.snapshot(), sessionId, token);
  // A finished request can have left owner RAM; its queued replies cannot.
  let cold: OwnedMessage | undefined;
  if (!runtime.state.snapshot().messages.get(id))
    [cold] = await db.select().from(agentBusMessages).where(eq(agentBusMessages.id, id)).limit(1);
  const result = (await mutateOwnerState(runtime, {
    kind: 'messaging.processed',
    principal: `agent:${first.address.id}`,
    payload: { messageId: id, sessionId },
    authorize(snapshot) {
      const current = boundAddress(snapshot, sessionId, token, first.session.bindingGeneration);
      if (current.address.id !== first.address.id)
        throw new ConflictError('Agent address binding changed', 'agent_messaging_binding_stale');
    },
    prepare(ctx) {
      // A draft table is a view as of the call: read it again after every write.
      const messages = () => ctx.draft.table('agentBusMessages'),
        addressId = first.address.id;
      const work = messages().get(id) ?? cold;
      if (!work || work.senderAddressId !== addressId)
        throw new NotFoundError('Message not found', 'agent_messaging_message_not_found');
      if (!work.workKind)
        throw new ValidationError(
          `Message ${id} is not work: agent_processed acknowledges the result of work you requested with agent_request. Nothing was acknowledged.`,
          { param: 'message_id' },
        );
      if (!work.taskResultStatus)
        throw new ConflictError(
          `Work ${id} has no durable result yet, so nothing was acknowledged. Its progress replies and its result stay delivered; call agent_processed again after you have read and handled the result.`,
          'agent_messaging_work_result_pending',
          { state: work.status },
        );
      const now = new Date().toISOString(),
        key = workResultNoticeKey(id),
        settled: string[] = [],
        inFlight: string[] = [];
      for (const listed of messages().by('targetAddressId', addressId)) {
        // Taking a batch apart below changes its other members; read each row as it is now.
        const row = messages().get(listed.id)!;
        const reply =
          row.kind === 'reply' && row.replyToMessageId === id && row.conversationId === work.conversationId;
        const notice =
          row.kind === 'presence_notice' &&
          row.senderAddressId === SERVER_ADDRESS_ID &&
          row.coalesceKey === key;
        if (!reply && !notice) continue;
        const root = row.status === 'batched' && row.digestId ? messages().get(row.digestId) : undefined;
        if (
          !untouched(row) ||
          !(row.status === 'queued' || (root && root.status === 'queued' && untouched(root)))
        ) {
          if (['leased', 'accepted', 'batched', 'reboot_hold'].includes(row.status)) inFlight.push(row.id);
          continue;
        }
        // A batch nobody has seen yet is taken apart, as presentation does on
        // rebuild; the next claim batches the rest again.
        if (root) {
          stageUpdate(ctx, 'agentBusMessages', root.id, {
            status: 'canceled',
            canceledAt: now,
            leaseUntil: null,
            claimId: null,
            lastErrorCode: RECIPIENT_PROCESSED,
            updatedAt: now,
          });
          for (const member of messages().by('digestId', root.id))
            if (member.status === 'batched' && member.id !== row.id)
              stageUpdate(ctx, 'agentBusMessages', member.id, {
                status: 'queued',
                digestId: null,
                updatedAt: now,
              });
        }
        stageUpdate(ctx, 'agentBusMessages', row.id, {
          status: 'completed',
          completedAt: now,
          digestId: null,
          leaseOwner: null,
          leaseUntil: null,
          lastErrorCode: RECIPIENT_PROCESSED,
          updatedAt: now,
        });
        settled.push(row.id);
      }
      stageProcessedWorkEdge(ctx, addressId, work, now);
      const body = {
        message_id: id,
        task_result_status: work.taskResultStatus,
        settled_message_ids: settled,
        in_flight_message_ids: inFlight,
      };
      adminAudit(
        ctx,
        'agent_messaging.processed',
        { ...body, address_id: addressId, session_id: sessionId },
        now,
      );
      return body as unknown as Json;
    },
  })) as {
    message_id: string;
    settled_message_ids: string[];
    in_flight_message_ids: string[];
  };
  for (const settled of result.settled_message_ids)
    wsPublisher.publish('agent_messaging.message.changed', {
      message_id: settled,
      status: 'completed',
    });
  return {
    ...result,
    note: result.settled_message_ids.length
      ? 'Settled as processed: these deliveries no longer wake this session. Their originals stay readable with agent_message_get.'
      : 'Nothing was waiting for a native presentation; the acknowledgement is recorded.',
    ...(result.in_flight_message_ids.length
      ? {
          in_flight_note: 'Already offered to this session; finish each with agent_listen as usual.',
        }
      : {}),
  };
}
