import { type AgentBusMessage } from '../../db/schema.js';
import { decrypt } from '../../security/secret-box.js';
import type { Keyring } from '../../security/keyring.js';
import { SERVER_ADDRESS_ID } from './groups.js';

/** Match only internally generated, complete routine notices, never peer text. */
export function routineNoticeKind(
  message: AgentBusMessage,
  keyring: Keyring,
): 'scope' | 'director' | null {
  if (
    message.senderAddressId !== SERVER_ADDRESS_ID ||
    message.senderSessionId !== null ||
    message.workKind !== null ||
    message.executionContractVersion !== 1 ||
    message.contentBytes > 262144
  )
    return null;
  let content: string;
  try {
    content = decrypt(message.contentEnc, keyring);
  } catch {
    return null;
  }
  if (message.kind !== 'presence_notice' || !message.targetSessionId) return null;
  try {
    const body = JSON.parse(content.slice(content.lastIndexOf('\n') + 1));
    if (
      content.startsWith('GIT-DIRECTOR/1\n') &&
      typeof body.clone_id === 'string' &&
      body.clone_id &&
      typeof body.event_id === 'string' &&
      typeof body.observed_at === 'string' &&
      (body.target_branch === undefined || typeof body.target_branch === 'string') &&
      ['work_scope_changed', 'merge_reported'].includes(body.kind)
    )
      return 'director';
    if (!content.startsWith('SCOPE/1\n')) return null;
    if (
      typeof body.scope_id !== 'string' ||
      body.events_truncated !== false ||
      !Array.isArray(body.events) ||
      body.events.length === 0 ||
      body.events.length > 50 ||
      !body.events.every(
        (event: unknown) =>
          event &&
          typeof event === 'object' &&
          ['presence', 'claim'].includes((event as { kind?: string }).kind ?? ''),
      )
    )
      return null;
    return 'scope';
  } catch {
    return null;
  }
}
