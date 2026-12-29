import { eq } from 'drizzle-orm';
import type { OwnerStateSnapshot } from '../../control-plane/state/store.js';
import type { Database } from '../../db/client.js';
import { agentMessages } from '../../db/schema.js';
import { NotFoundError } from '../../http/errors.js';
import type { Keyring } from '../../security/keyring.js';
import { decrypt } from '../../security/secret-box.js';
import { queuedMessageExpired } from '../agent-portal.js';
import { isTruthyFlagValue } from '../settings.js';

/** Portal ring metadata. The mailbox never carries the body; `readPortalMessage` shows it. */
export function portalMailboxEntry(messageId: string, adminId: number, name: string) {
  return {
    source: 'portal',
    message_id: messageId,
    kind: 'portal',
    from: { address: `admin:${adminId}`, alias: name, engine: 'operator', fqdn: null },
    expires_at: null,
  };
}

/** Waiting or delivered. A canceled or dead message was withdrawn or never reached the agent. */
const READABLE = ['queued', 'leased', 'reboot_hold', 'accepted'];

/**
 * `agent_message_get` on an operator Portal message of the calling session, or
 * null when it is not this session's to read. Strictly read-only: no claim and
 * no read receipt, so the message still arrives through the receiver.
 * `snapshot` authenticates the caller on every call.
 */
export async function readPortalMessage(
  db: Database,
  keyring: Keyring,
  sessionId: string,
  messageId: string,
  snapshot: () => OwnerStateSnapshot,
): Promise<Record<string, unknown> | null> {
  const find = () => {
    const state = snapshot();
    if (!isTruthyFlagValue(state.setting('agent_portal_enabled'), false)) return null;
    const row = state.table('agentMessages').by('messageId', messageId)[0];
    if (!row || row.sessionId !== sessionId || !READABLE.includes(row.status)) return null;
    const admin = row.adminUserId === null ? undefined : state.table('adminUsers').get(row.adminUserId);
    if (admin?.active !== 1) return null;
    // Still listed until a claim cancels it, but the operator hears it was not delivered.
    if (queuedMessageExpired(row))
      throw new NotFoundError('This operator message expired before it was delivered', 'agent_messaging_message_not_found');
    return { row, admin };
  };
  const listed = find();
  if (!listed) return null;
  const [body] = await db.select().from(agentMessages).where(eq(agentMessages.id, listed.row.id)).limit(1);
  // The operator may have withdrawn it while the body was read.
  const current = find();
  if (!body || !current) return null;
  const { row, admin } = current;
  return {
    message: {
      id: row.messageId,
      source: 'portal',
      kind: row.kind,
      sender: portalMailboxEntry(row.messageId, admin.id, admin.name).from,
      prompt_id: row.promptId,
      status: row.status,
      content: decrypt(body.contentEnc, keyring),
      metadata: body.metadataEnc ? JSON.parse(decrypt(body.metadataEnc, keyring)) : {},
      accepted_at: row.acceptedAt,
      created_at: row.createdAt,
    },
    ...(row.status === 'accepted'
      ? {}
      : {
          note: 'Operator Portal message, not delivered to this session yet. Reading it acknowledges nothing: it is still delivered later, and only then can agent_receiver_reply answer it. Until then the operator can withdraw it; agent_portal_say reaches the operator meanwhile.',
        }),
  };
}
