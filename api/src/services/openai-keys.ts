import { ownerRuntimeFor, mutateOwnerState, setOwnerRequestPrincipal, type OwnerMutationContext } from '../control-plane/state/runtime.js';
import { stageUpdate, stageDelete } from '../control-plane/state/rows.js';
import { adminAudit } from '../control-plane/state/admin.js';
import { recordGatewayKeyUse, pendingGatewayKeyUse } from './gateway-key-usage.js';
import { UnauthorizedError } from '../http/errors.js';
import { randomBytes } from 'node:crypto';
import type { Database } from '../db/client.js';
import { openaiApiKeys, type OpenaiApiKey } from '../db/schema.js';
import { nowIso } from '../util/timestamp.js';
import { ENGINE_CODEX, type Engine } from '../util/engine.js';
import { mergeKeyRoute } from './api-key-routing.js';
import type { ApiFallback } from './api-surfaces.js';
import { sha256Hex } from '../security/hash.js';

/**
 * Service for the `openai_api_keys` table. Owns issuance, validation, and
 * mutation of bearer keys used by the `/v1/*` OpenAI-compat endpoints. The key
 * layout (`sk-cdx-<64-hex>`) is engine-scoped via the `engine` column so the
 * Claude worktree can reuse the same table with a different prefix.
 */

export const OPENAI_KEY_PREFIX = 'sk-cdx-';

export interface IssuedKey {
  key: string; // returned once; never persisted in plaintext
  record: OpenaiApiKey;
}

export interface CreateKeyInput {
  name: string;
  adminUserId?: number | null;
  expiresAt?: string | null;
  engine?: Engine;
  backendEngine?: Engine | null;
  /** Per-key gateway source override; null/undefined follows the surface default. */
  source?: 'emulated' | 'upstream' | null;
  /** Fallback beside a pinned `upstream` source; null/undefined means none. */
  fallback?: ApiFallback;
  /** Provider key tried first beside a pinned `upstream` source; null/undefined means none. */
  providerKeyId?: number | null;
  prefix?: string;
}

/** Editable routing and name of a key; `undefined` leaves a field unchanged. */
export interface UpdateKeyChanges {
  name?: string;
  backendEngine?: Engine | null;
  source?: 'emulated' | 'upstream' | null;
  fallback?: ApiFallback;
  providerKeyId?: number | null;
}

type KeyRecord = Omit<OpenaiApiKey, 'keyHash'>;

export interface UpdatedKey {
  record: OpenaiApiKey;
  /** Only the fields whose stored value changed. */
  changes: Partial<Record<'name' | 'backend_engine' | 'source' | 'fallback' | 'provider_key_id', { from: string | number | null; to: string | number | null }>>;
}

/** Apply `changes` to `row` with the key route merge rule; throws 400 on an invalid pair. */
function planUpdate(row: Pick<KeyRecord, 'name' | 'backendEngine' | 'source' | 'fallback' | 'providerKeyId'>, changes: UpdateKeyChanges) {
  const route = mergeKeyRoute({ source: row.source ?? null, fallback: row.fallback ?? null, providerKeyId: row.providerKeyId ?? null }, changes);
  const next = {
    name: changes.name ?? row.name,
    backendEngine: changes.backendEngine !== undefined ? changes.backendEngine : row.backendEngine ?? null,
    source: route.source,
    fallback: route.fallback,
    providerKeyId: route.providerKeyId,
  };
  const diff: UpdatedKey['changes'] = {};
  const fields = [['name', 'name'], ['backendEngine', 'backend_engine'], ['source', 'source'], ['fallback', 'fallback'], ['providerKeyId', 'provider_key_id']] as const;
  for (const [field, wire] of fields) {
    const from = (row[field] ?? null) as string | number | null;
    const to = (next[field] ?? null) as string | number | null;
    if (from !== to) diff[wire] = { from, to };
  }
  return { next, diff };
}

export interface OpenAiKeyServiceDeps {
  db: Database;
}

/** A key value and the row that will hold its hash; nothing is stored yet. */
export interface MintedKey {
  key: string;
  adminUserId: number | null;
  /** The issue command's payload: the hash, never the value. */
  payload: {
    name: string;
    engine: Engine;
    backendEngine: Engine | null;
    source: 'emulated' | 'upstream' | null;
    fallback: ApiFallback;
    providerKeyId: number | null;
    keyHash: string;
    expiresAt: string | null;
  };
}

export function mintKey(input: CreateKeyInput): MintedKey {
  const name = input.name.trim();
  if (name === '') throw new Error('name is required');
  const engine: Engine = input.engine ?? ENGINE_CODEX;
  const raw = randomBytes(32).toString('hex');
  const key = `${input.prefix ?? ({ codex: OPENAI_KEY_PREFIX, claude: 'sk-ant-', grok: 'sk-cgx-', kimi: 'sk-ckx-' } satisfies Record<Engine, string>)[engine]}${raw}`;
  return {
    key,
    adminUserId: input.adminUserId ?? null,
    payload: {
      name,
      engine,
      backendEngine: input.backendEngine ?? null,
      source: input.source ?? null,
      fallback: input.fallback ?? null,
      providerKeyId: input.providerKeyId ?? null,
      keyHash: sha256Hex(key),
      expiresAt: input.expiresAt ?? null,
    },
  };
}

const prefixOf = (key: string): string => `${key.slice(0, 16)}...`;

/** Stage the row of a minted key and its audit in the running command; the record exists once the writes ran. */
export function stageIssuedKey(ctx: OwnerMutationContext, minted: MintedKey, now: string): () => OpenaiApiKey {
  let record: OpenaiApiKey;
  const row = {
    ...minted.payload,
    keyPrefix: prefixOf(minted.key),
    adminUserId: minted.adminUserId,
    isActive: 1,
    useCount: 0,
    lastUsedAt: null,
    lastRefusal: null,
    createdAt: now,
    updatedAt: now,
  };
  ctx.write(async (tx) => {
    const [inserted] = await tx.insert(openaiApiKeys).values(row);
    record = { ...row, id: Number(inserted.insertId) };
    ctx.draft.upsert('openaiApiKeys', record);
  });
  adminAudit(ctx, 'gateway.key.issued', () => ({ key_id: record.id, name: row.name, engine: row.engine }));
  return () => record;
}

/**
 * Stage a new value for an existing key: the row keeps its id, name, route and
 * counters, the old value stops working with this commit (open responses of it
 * included) and the new one works, also when the key was switched off.
 */
export function stageReplacedKey(ctx: OwnerMutationContext, keyId: number, minted: MintedKey, now: string): OpenaiApiKey {
  const old = ctx.snapshot.table('openaiApiKeys').get(keyId)!;
  const keyPrefix = prefixOf(minted.key);
  const record = stageUpdate(ctx, 'openaiApiKeys', keyId, {
    keyHash: minted.payload.keyHash,
    keyPrefix,
    expiresAt: minted.payload.expiresAt,
    isActive: 1,
    lastRefusal: null,
    updatedAt: now,
  });
  adminAudit(ctx, 'gateway.key.replaced', { key_id: keyId, name: old.name, engine: old.engine, old_prefix: old.keyPrefix, new_prefix: keyPrefix });
  return record as OpenaiApiKey;
}

/**
 * The fleet secret a key request filled goes with its key, unless its value was
 * replaced since (`lastRotatedAt` moved on): then it is somebody's own credential.
 */
function stageRequestedSecretRemoval(ctx: OwnerMutationContext, keyId: number, now: string): void {
  for (const request of ctx.snapshot.table('apiKeyRequests').by('keyId', keyId)) {
    const secret = request.secretId === null ? undefined : ctx.draft.table('secrets').get(request.secretId);
    if (!secret || secret.deletedAt || secret.lastRotatedAt !== request.decidedAt) continue;
    stageUpdate(ctx, 'secrets', secret.id, { deletedAt: now, updatedAt: now });
    adminAudit(ctx, 'secret.deleted', { id: secret.id, key_id: keyId });
  }
}

export class OpenAiKeyService {
  constructor(private readonly deps: OpenAiKeyServiceDeps) {}

  /**
   * Issue a fresh API key. The raw value is returned exactly once; only its
   * sha256 hash is stored.
   */
  async issue(input: CreateKeyInput): Promise<IssuedKey> {
    const minted = mintKey(input);
    const owner = ownerRuntimeFor(this.deps.db);
    return await mutateOwnerState(owner, {
      kind: 'gateway.key.issue',
      payload: minted.payload,
      prepare(ctx) {
        const record = stageIssuedKey(ctx, minted, nowIso());
        return () => ({ key: minted.key, record: record() });
      },
    }) as unknown as IssuedKey;
  }

  /**
   * Resolve a bearer token to its key record. Returns null when the key is
   * unknown, disabled, expired, or scoped to a different engine.
   */
  async findActiveByBearer(
    bearerToken: string,
    engine: Engine = ENGINE_CODEX,
  ): Promise<OpenaiApiKey | null> {
    if (!bearerToken) return null;
    const hash = sha256Hex(bearerToken);
    const owner=ownerRuntimeFor(this.deps.db);owner.assertOwner();const row=owner.state.snapshot().table('openaiApiKeys').by('keyHash',hash).find(row=>row.engine===engine);
          if(!row||row.isActive!==1||row.expiresAt&&Date.parse(row.expiresAt)<=Date.now())return null;
          setOwnerRequestPrincipal({principal:`gateway-key:${row.id}`,revalidate(snapshot){const key=snapshot.table('openaiApiKeys').get(row.id);if(!key||key.keyHash!==hash||key.engine!==engine||key.backendEngine!==row.backendEngine||(key.source??null)!==(row.source??null)||(key.fallback??null)!==(row.fallback??null)||(key.providerKeyId??null)!==(row.providerKeyId??null)||key.isActive!==1||key.expiresAt&&Date.parse(key.expiresAt)<=Date.now())throw new UnauthorizedError('Gateway key authority changed');}});
          return row;
  }

  /**
   * Record one use of a key. Increments `use_count`, refreshes `last_used_at`
   * and `updated_at`. Failures are silent — bumping the counter is best-effort.
   */
  async touch(id: number): Promise<void> {
    recordGatewayKeyUse(this.deps.db,id);return;
  }

  /** Engine-scoped listing for the admin UI (no hashes). */
  async listByEngine(engine: Engine): Promise<Array<Omit<OpenaiApiKey, 'keyHash'>>> {
    const owner=ownerRuntimeFor(this.deps.db);owner.assertOwner();return [...owner.state.snapshot().table('openaiApiKeys').by('engine',engine)].sort((a,b)=>b.createdAt.localeCompare(a.createdAt)).map(({keyHash:_,...row})=>{const usage=pendingGatewayKeyUse(owner,row.id);return {...row,useCount:row.useCount+(usage?.count??0),lastUsedAt:usage?.at??row.lastUsedAt};});
  }

  /**
   * Toggle a key's active state, scoped to `engine` so a codex-admin request
   * can't mutate (or silently no-op on) a claude-owned row that happens to
   * share the same auto-increment id. Returns null when no row matched the
   * (id, engine) pair so callers can surface a 404.
   */
  async setActive(
    id: number,
    active: boolean,
    engine: Engine = ENGINE_CODEX,
  ): Promise<OpenaiApiKey | null> {
    const owner=ownerRuntimeFor(this.deps.db);
    return await mutateOwnerState(owner,{kind:'gateway.key.active',payload:{id,active,engine},prepare(ctx){const row=ctx.snapshot.table('openaiApiKeys').get(id);if(!row||row.engine!==engine)return null;const next=stageUpdate(ctx,'openaiApiKeys',id,{isActive:active?1:0,updatedAt:nowIso()});adminAudit(ctx,'gateway.key.active',{key_id:id,active,engine});return next;}}) as unknown as OpenaiApiKey|null;
  }

  /**
   * Change a key's name and routing (`backend_engine`, `source`, `fallback`),
   * scoped to `engine` like `setActive`. The final source/fallback pair is
   * checked against the stored row (`mergeKeyRoute`). Returns null when no row
   * matched the (id, engine) pair. A changed route also fails the request
   * principal revalidation, so it cuts the key's open responses.
   */
  async update(id: number, engine: Engine, changes: UpdateKeyChanges): Promise<UpdatedKey | null> {
    const owner=ownerRuntimeFor(this.deps.db);
    return await mutateOwnerState(owner,{kind:'gateway.key.update',payload:{id,engine,changes:Object.fromEntries(Object.entries(changes).filter(([,value])=>value!==undefined))},prepare(ctx){
      const row=ctx.snapshot.table('openaiApiKeys').get(id);if(!row||row.engine!==engine)return null;
      const {next,diff}=planUpdate(row,changes);
      if(Object.keys(diff).length===0)return {record:row,changes:diff};
      const saved=stageUpdate(ctx,'openaiApiKeys',id,{...next,updatedAt:nowIso()});
      adminAudit(ctx,'gateway.key.updated',{key_id:id,engine,changes:diff});
      return {record:saved,changes:diff};
    }}) as unknown as UpdatedKey|null;
  }

  /**
   * Delete a key, scoped to `engine` for the same reason as `setActive`, with
   * the fleet secret an approved key request stored it in.
   * Returns false when no row matched the (id, engine) pair.
   */
  async delete(id: number, engine: Engine = ENGINE_CODEX): Promise<boolean> {
    const owner=ownerRuntimeFor(this.deps.db);
    return await mutateOwnerState(owner,{kind:'gateway.key.delete',payload:{id,engine},prepare(ctx){const row=ctx.snapshot.table('openaiApiKeys').get(id);if(!row||row.engine!==engine)return false;stageDelete(ctx,'openaiApiKeys',id);stageRequestedSecretRemoval(ctx,id,nowIso());adminAudit(ctx,'gateway.key.deleted',{key_id:id,engine});return true;}}) as boolean;
  }

}
