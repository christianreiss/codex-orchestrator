/**
 * What an app key was last refused by this server itself, so that the console
 * can show it (`refusal` of a key row). One record per key: the last refusal
 * and the kind of request it hit. A request of the same kind that is answered
 * clears it; a different one does not, because a client whose connection test
 * works can still be refused with every real request.
 */
import { mutateOwnerState, ownerRuntimeFor, withOwnerBackgroundScope } from '../control-plane/state/runtime.js';
import { stageUpdate } from '../control-plane/state/rows.js';
import { wsPublisher } from '../ws/publisher.js';

export interface KeyRefusal {
  at: string;
  code: string;
  message: string;
}
interface StoredRefusal extends KeyRefusal {
  kind: string;
}

/** A client that stopped asking leaves no red mark behind for good. */
const SHOWN_MS = 24 * 60 * 60_000;
/** A client that retries in a loop costs one write a minute. */
const REPEAT_MS = 60_000;
const MESSAGE_CHARS = 300;

function stored(value: unknown): StoredRefusal | null {
  if (typeof value !== 'string') return null;
  try {
    const refusal = JSON.parse(value) as StoredRefusal | null;
    return refusal && Number.isFinite(Date.parse(refusal.at)) ? refusal : null;
  } catch {
    return null;
  }
}

/** The refusal the console shows for a key row; null when there is none of the last day. */
export function shownRefusal(row: { lastRefusal?: string | null }, now = Date.now()): KeyRefusal | null {
  const refusal = stored(row.lastRefusal);
  if (!refusal || now - Date.parse(refusal.at) > SHOWN_MS) return null;
  return { at: refusal.at, code: String(refusal.code), message: String(refusal.message) };
}

/** Keep (`failure`) or clear (null) the refusal of a key after a request of this kind. */
export async function noteKeyOutcome(db: object, id: number, kind: string, failure: { code: string; message: string } | null): Promise<void> {
  const owner = ownerRuntimeFor(db);
  const row = owner?.state.snapshot().table('openaiApiKeys').get(id);
  if (!owner || !row) return;
  const now = Date.now(), prior = stored(row.lastRefusal);
  if (failure ? prior?.kind === kind && prior.code === failure.code && now - Date.parse(prior.at) < REPEAT_MS : prior?.kind !== kind) return;
  const message = failure && (failure.message.length > MESSAGE_CHARS ? `${failure.message.slice(0, MESSAGE_CHARS - 1)}…` : failure.message);
  const lastRefusal = failure ? JSON.stringify({ at: new Date(now).toISOString(), code: failure.code, message, kind }) : null;
  await withOwnerBackgroundScope(() =>
    mutateOwnerState(owner, {
      kind: 'gateway.key.refusal',
      principal: 'system:gateway-usage',
      payload: { id, lastRefusal },
      prepare(ctx) {
        if (ctx.snapshot.table('openaiApiKeys').has(id)) stageUpdate(ctx, 'openaiApiKeys', id, { lastRefusal });
        return null;
      },
    }),
  );
  wsPublisher.publish('apikey.updated', { id, engine: row.engine, fields: ['refusal'] });
}
