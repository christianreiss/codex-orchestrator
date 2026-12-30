/**
 * Key requests on the phone: one agent portal question per request, written by
 * the server in the asking agent's conversation, answered with a button.
 *
 * The answer is applied inside the portal's own owner command, so the key, its
 * secret, the decision and the answered question commit together. It allows
 * exactly what was asked for; changing it is the console's job. Only a console
 * user with `keys.manage` decides. Any other text is an ordinary message to the
 * agent: the portal takes the question off the conversation and the request
 * keeps waiting in the console.
 *
 * The question's id is random, stored with the request and never told to the
 * agent, and the portal refuses a second question under a used id, so an agent
 * cannot put its own words in front of these buttons.
 */
import { ForbiddenError } from '../../http/errors.js';
import { roleHasCapability } from '../../security/capabilities.js';
import { ownerRuntimeFor } from '../../control-plane/state/runtime.js';
import type { OwnerStateSnapshot } from '../../control-plane/state/store.js';
import { registerPortalAnswerHook, type PortalAnswerInput } from '../agent-portal/answer-hooks.js';
import { API_SURFACES } from '../api-surfaces.js';
import {
  keyRequestDecided, keyRequestStatus, mintRequestedKey, stageKeyApproval, stageKeyDenial, surfaceOfRequest,
  type KeyDecider, type KeyRequestRow,
} from '../api-key-requests.js';
import { SecretsService } from '../secrets.js';
import type { ReplacedKey } from './replacement.js';

export const KEY_REQUEST_CHOICES = [
  { label: 'Erlauben', value: 'approve' },
  { label: 'Ablehnen', value: 'deny' },
] as const;
const EXCHANGE_CHOICES = [
  { label: 'Austauschen', value: 'approve' },
  { label: 'Ablehnen', value: 'deny' },
] as const;
export const choicesOf = (row: Pick<KeyRequestRow, 'replacesKeyId'>) => (row.replacesKeyId === null ? KEY_REQUEST_CHOICES : EXCHANGE_CHOICES);

/** What the operator reads. The agent's own words are quoted as such, each on one line. */
export function keyRequestQuestion(row: KeyRequestRow, old: ReplacedKey | null = null): string {
  const flat = (text: string) => text.replace(/\s+/g, ' ').trim();
  if (row.replacesKeyId !== null)
    return [
      `${row.agentName ?? 'Ein Agent'} möchte einen API-Schlüssel austauschen.`,
      '',
      `Schlüssel: „${flat(row.name)}“${old?.key_prefix ? ` (${old.key_prefix})` : ''}`,
      `Grund (Angabe des Agenten): „${flat(row.purpose)}“`,
      `Schnittstelle: ${API_SURFACES[surfaceOfRequest(row)].label}`,
      `Zuletzt benutzt: ${old?.last_used_at ?? 'nie'}`,
      `Neuer Schlüssel gültig: ${row.keyExpiresAt ? `bis ${row.keyExpiresAt}` : 'unbegrenzt'}`,
      `Ablage: Secret ${row.secretSlug}`,
      '',
      'Mit „Austauschen“ gilt der alte Schlüssel sofort nicht mehr, auch nicht für Programme, die ihn noch benutzen.',
    ].join('\n');
  return [
    `${row.agentName ?? 'Ein Agent'} möchte einen API-Schlüssel.`,
    '',
    `Name: „${flat(row.name)}“`,
    `Zweck (Angabe des Agenten): „${flat(row.purpose)}“`,
    `Schnittstelle: ${API_SURFACES[surfaceOfRequest(row)].label}`,
    `Gültig: ${row.keyExpiresAt ? `bis ${row.keyExpiresAt}` : 'unbegrenzt'}`,
    `Ablage: Secret ${row.secretSlug}`,
    '',
    'Einstellungen ändern kannst du in der Konsole unter API keys.',
  ].join('\n');
}

const decisionOf = (input: PortalAnswerInput, row: KeyRequestRow): 'approve' | 'deny' | null => {
  const wanted = (input.choiceValue ?? input.text).trim().toLowerCase();
  return choicesOf(row).find((choice) => choice.value === wanted || choice.label.toLowerCase() === wanted)?.value ?? null;
};

function answer(input: PortalAnswerInput): (() => void) | void {
  const { ctx, prompt, deps } = input;
  const row = ctx.draft.table('apiKeyRequests').by('promptId', prompt.id)[0];
  // An answer whose delivery failed reopens its question; the decision already stands.
  if (!row || keyRequestStatus(row, Date.now()) !== 'pending') return;
  const decision = decisionOf(input, row);
  if (!decision) return;
  if (!roleHasCapability(input.user.accessLevel, 'keys.manage'))
    throw new ForbiddenError('Only an operator who manages API keys can answer a key request');
  const decider: KeyDecider = { id: input.user.id, via: 'portal' };
  if (decision === 'approve') {
    const secrets = new SecretsService({ db: deps.db, keyring: deps.keyring });
    stageKeyApproval(ctx, secrets, deps.publicBaseUrl, row, decider, mintRequestedKey(row, decider, {}));
  } else stageKeyDenial(ctx, row, decider, null);
  return () => {
    const decided = ownerRuntimeFor(deps.db).state.snapshot().table('apiKeyRequests').get(row.id);
    if (decided) keyRequestDecided(decided, deps.publicBaseUrl, deps.db);
  };
}
registerPortalAnswerHook(answer);

/** Sends one question to an agent's own portal conversation, with the proof of the call that asked. */
export type KeyRequestPortalSender = (
  sessionId: string,
  bridge: { token: string; hostId: number },
  event: { clientEventId: string; payload: Record<string, unknown> },
) => Promise<unknown>;

/**
 * After the request committed; best effort, the console lists it either way. A
 * question the agent already waits on is never replaced: the portal keeps one
 * open question per conversation.
 */
export async function sendKeyRequestQuestion(
  send: KeyRequestPortalSender | undefined,
  snapshot: OwnerStateSnapshot,
  bridge: { sessionId: string; token: string; hostId: number } | undefined,
  row: KeyRequestRow,
  old: ReplacedKey | null = null,
): Promise<boolean> {
  if (!send || !bridge || !row.promptId) return false;
  const now = new Date().toISOString();
  if (snapshot.table('agentPrompts').by('sessionId', bridge.sessionId).some((prompt) => prompt.status === 'open' && (!prompt.expiresAt || prompt.expiresAt > now))) return false;
  try {
    await send(bridge.sessionId, { token: bridge.token, hostId: bridge.hostId }, {
      clientEventId: `api-key-request:${row.id}`,
      payload: { question: keyRequestQuestion(row, old), answer_mode: 'both', choices: choicesOf(row).map((choice) => ({ ...choice })), prompt_id: row.promptId, important: true },
    });
    return true;
  } catch {
    return false;
  }
}
