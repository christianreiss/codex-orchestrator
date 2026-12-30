/**
 * Exchanging an app key: which key an agent means, and what allowing it renews.
 *
 * An agent names the old key by the fleet secret that holds it or, when it came
 * across one in a file or a log, by the key itself. The key's value goes into no
 * error, audit, payload or answer; only its row id is stored. Allowing gives the
 * row a new value (`stageReplacedKey`) and puts that into every secret that held
 * the old one, so whoever reads the secret has the new key at once.
 */
import type { StateRow } from '../../control-plane/state/catalog.js';
import type { OwnerMutationContext, OwnerRuntime } from '../../control-plane/state/runtime.js';
import type { OwnerStateSnapshot } from '../../control-plane/state/store.js';
import { ForbiddenError, NotFoundError, ValidationError } from '../../http/errors.js';
import { sha256Hex } from '../../security/hash.js';
import { pendingGatewayKeyUse } from '../gateway-key-usage.js';
import { GATEWAY_KEY_SHAPE } from '../provider-api-keys.js';
import { secretInScope, type SecretScope } from '../secret-scope.js';
import type { SecretsService } from '../secrets.js';

type KeyRow = Readonly<StateRow<'openaiApiKeys'>>;
type Exchange = Pick<StateRow<'apiKeyRequests'>, 'replacesKeyId' | 'secretSlug' | 'createdAt'>;

const unknownKey = (message: string) => new NotFoundError(message, 'api_key_unknown');

/**
 * The key `replaces` names and the secret its new value goes to: the named one, else the first
 * that holds the key and that the host may read, else null. No message repeats what was passed:
 * somebody may pass a key where a slug was meant.
 */
export function resolveReplaced(
  snapshot: OwnerStateSnapshot, secrets: SecretsService, replaces: string, scope: SecretScope,
): { key: KeyRow; slug: string | null } {
  const keyOf = (digest: string) => snapshot.table('openaiApiKeys').by('keyHash', digest)[0];
  const text = replaces.trim();
  if (GATEWAY_KEY_SHAPE.test(text)) {
    const key = keyOf(sha256Hex(text));
    if (!key)
      throw unknownKey('This key does not work here: it was already revoked or exchanged, or another server issued it. If your tool needs one, ask with api_key_request.');
    return { key, slug: secrets.holding(snapshot, key.keyHash).find((secret) => secretInScope(scope, secret.slug))?.slug ?? null };
  }
  let named: { slug: string; digest: string | null };
  try {
    named = secrets.digestOfSlug(snapshot, text);
  } catch (error) {
    if (!(error instanceof ValidationError)) throw error;
    throw new ValidationError('replaces must be the slug of a fleet secret, or the whole app key (sk-cdx-, sk-ant-, sk-cgx- or sk-ckx- and 64 hex digits). A vendor\'s own key (OpenAI, Anthropic, …) is revoked with that vendor.', { param: 'replaces' });
  }
  if (!secretInScope(scope, named.slug))
    throw new ForbiddenError('This secret is outside the secret scope of this host. An operator can widen the scope on the host page.', 'secret_out_of_scope');
  const key = named.digest === null ? undefined : keyOf(named.digest);
  if (!key)
    throw unknownKey('No fleet secret of this name holds an app key of this server. A vendor\'s own key (OpenAI, Anthropic, …) is revoked with that vendor; secret_list shows the secrets.');
  return { key, slug: named.slug };
}

/**
 * What allowing `row` renews. `key` is undefined when the row asks for a further key or when an
 * operator revoked the old one meanwhile. In that case the secret still holds the dead key exactly
 * if nobody gave it another value since the request.
 */
export function replacedParts(
  ctx: OwnerMutationContext, secrets: SecretsService, row: Exchange,
): { key: KeyRow | undefined; holders: Array<{ id: number; slug: string }> } {
  if (row.replacesKeyId === null) return { key: undefined, holders: [] };
  const key = ctx.snapshot.table('openaiApiKeys').get(row.replacesKeyId);
  if (key) return { key, holders: secrets.holding(ctx.snapshot, key.keyHash) };
  const left = ctx.snapshot.table('secrets').by('slug', row.secretSlug)[0];
  return { key, holders: left && !left.deletedAt && left.lastRotatedAt !== null && left.lastRotatedAt <= row.createdAt ? [left] : [] };
}

/** The old key as an operator recognises it. */
export interface ReplacedKey {
  /** Null: revoked since the agent asked. */
  key_prefix: string | null;
  last_used_at: string | null;
}

export function replacedKeyOf(owner: OwnerRuntime, row: Pick<Exchange, 'replacesKeyId'>): ReplacedKey | null {
  if (row.replacesKeyId === null) return null;
  const key = owner.state.snapshot().table('openaiApiKeys').get(row.replacesKeyId);
  return { key_prefix: key?.keyPrefix ?? null, last_used_at: key ? pendingGatewayKeyUse(owner, key.id)?.at ?? key.lastUsedAt : null };
}
