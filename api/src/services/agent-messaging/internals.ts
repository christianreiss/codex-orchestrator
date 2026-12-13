/**
 * Small shared primitives: lease-owner parsing, host fingerprints, error shapes.
 *
 * Part of the `agent-messaging` module; the public interface is the
 * `AgentMessagingService` facade in `../agent-messaging.ts`.
 */

import { timingSafeEqual } from 'node:crypto';

import { type Host } from '../../db/schema.js';
import { sha256Hex } from '../../security/hash.js';

/** Fan-out reports per member, so a caller needs the code without the stack. */
export function errorCodeOf(error: unknown): string {
  const code = (error as { code?: unknown })?.code;
  return typeof code === 'string' ? code : 'agent_messaging_conference_send_failed';
}

export function errorMessageOf(error: unknown): string {
  const message = (error as { message?: unknown })?.message;
  return typeof message === 'string' ? message : 'Delivery failed';
}

export function safeHashEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, 'hex');
  const right = Buffer.from(b, 'hex');
  return left.length === right.length && left.length > 0 && timingSafeEqual(left, right);
}

export function hostAuthFingerprint(host: Pick<Host, 'apiKeyHash'> & { apiKey?: string; authFingerprint?: string }): string {
  // Owner admission deliberately omits cold credentials. Its fingerprint was
  // derived during hydration or the key-rotation command, before publication.
  if (host.authFingerprint) return host.authFingerprint;
  const credential = host.apiKeyHash || host.apiKey;
  if (!credential) throw new Error('Host credential fingerprint is unavailable');
  return sha256Hex(credential);
}
