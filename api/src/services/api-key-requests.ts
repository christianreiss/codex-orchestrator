/**
 * App keys agents ask for (docs/interface-api.md, "App keys agents ask for").
 *
 * An agent that builds a tool asks for a key of one of this server's AI APIs;
 * an operator allows or declines it in the console or, through the agent portal
 * (`api-key-requests/portal.ts`), on the phone. Allowing issues the key and
 * stores it as a fleet secret in one owner command, so there is never a key
 * without its secret or the other way round. The agent learns the secret's slug.
 *
 * To an agent an app key is an app key (operator decision 2026-12-29): who
 * answers it (`backend_engine`, `source`, `fallback`, `provider_key_id`) never
 * appears in a tool argument, a result, a notice or an error it can read. The
 * operator may set it while allowing.
 */
import { randomUUID } from 'node:crypto';
import type { Database } from '../db/client.js';
import { apiKeyRequests } from '../db/schema.js';
import { eq } from 'drizzle-orm';
import type { Json } from '../control-plane/commands.js';
import { adminAudit } from '../control-plane/state/admin.js';
import type { StateRow } from '../control-plane/state/catalog.js';
import { stageUpdate } from '../control-plane/state/rows.js';
import { mutateOwnerState, ownerRuntimeFor, type OwnerMutationContext, type OwnerRuntime } from '../control-plane/state/runtime.js';
import type { OwnerStateSnapshot } from '../control-plane/state/store.js';
import { ConflictError, NotFoundError, ValidationError } from '../http/errors.js';
import type { Keyring } from '../security/keyring.js';
import type { Engine } from '../util/engine.js';
import { isRfc3339, nowIso } from '../util/timestamp.js';
import { wsPublisher } from '../ws/publisher.js';
import { API_SURFACES, API_SURFACE_IDS, type ApiFallback, type ApiSurfaceId } from './api-surfaces.js';
import { mintKey, stageIssuedKey, type MintedKey } from './openai-keys.js';
import { parseSecretScope, secretInScope } from './secret-scope.js';
import { SECRETS_ENABLED_FLAG, SecretsService } from './secrets.js';
import type { PlanCaller } from './plans/owner.js';

export type KeyRequestRow = Readonly<StateRow<'apiKeyRequests'>>;
export type KeyRequestStatus = 'pending' | 'approved' | 'denied' | 'expired';

/** A request nobody answered in this time reads as expired and can no longer be allowed. */
export const KEY_REQUEST_TTL_MS = 7 * 86_400_000;
/** Waiting requests one agent may have at a time. */
export const KEY_REQUEST_MAX_OPEN = 5;
const NAME_MAX = 255;
const PURPOSE_MAX = 2000;
const REASON_MAX = 1000;

/** Who asks: the bound agent session, or only its host. Never taken from arguments. */
export interface KeyRequestCaller {
  host: { id: number };
  agent: PlanCaller | null;
}

export interface KeyRequestInput {
  api: ApiSurfaceId;
  name: string;
  purpose: string;
  secretSlug?: string;
  expiresAt?: string | null;
  requestId: string;
}

/** What the operator may set while allowing; an omitted field keeps what was asked for. */
export interface KeyApproval {
  name?: string;
  expiresAt?: string | null;
  backendEngine?: Engine | null;
  source?: 'emulated' | 'upstream' | null;
  fallback?: ApiFallback;
  providerKeyId?: number | null;
}

export interface KeyDecider {
  id: number;
  via: 'console' | 'portal';
}

export function keyRequestStatus(row: Pick<KeyRequestRow, 'status' | 'createdAt'>, now: number): KeyRequestStatus {
  if (row.status === 'approved' || row.status === 'denied') return row.status;
  return Date.parse(row.createdAt) + KEY_REQUEST_TTL_MS <= now ? 'expired' : 'pending';
}

/** `expires_at` of a key: absent or blank never expires, otherwise RFC3339 in the future. */
export function parseKeyExpiry(value: string | null | undefined, now: number): string | null {
  const text = value?.trim();
  if (!text) return null;
  if (!isRfc3339(text)) throw new ValidationError('expires_at must be an RFC3339 timestamp', { param: 'expires_at' });
  if (Date.parse(text) <= now) throw new ValidationError('expires_at must be in the future', { param: 'expires_at' });
  return text;
}

function requiredText(value: string, param: string, max: number): string {
  const text = value.trim();
  if (!text) throw new ValidationError(`${param} is required`, { param });
  if (text.length > max) throw new ValidationError(`${param} must be at most ${max} characters`, { param });
  return text;
}

/** `Jarvis Küche` → `api-key.jarvis-kuche`. */
export function defaultSecretSlug(name: string): string {
  const base = name.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 80).replace(/^-+|-+$/g, '');
  if (!base) throw new ValidationError('Pass secret_slug: the name has no letters or digits to build one from', { param: 'secret_slug' });
  return `api-key.${base}`;
}

export const surfaceOfRequest = (row: Pick<KeyRequestRow, 'engine'>): ApiSurfaceId =>
  API_SURFACE_IDS.find((id) => API_SURFACES[id].keyEngine === row.engine)!;

/** The addresses an app needs. Anthropic SDKs append `/v1` themselves, so they get their own. */
export function keyAddresses(surface: ApiSurfaceId, publicBaseUrl: string | undefined): Record<string, string> {
  const base = `${(publicBaseUrl ?? '').replace(/\/+$/, '')}${API_SURFACES[surface].basePath}`;
  return {
    base_url: base,
    models_url: `${base}/models`,
    ...(surface === 'anthropic' ? { sdk_base_url: base.replace(/\/v1$/, '') } : {}),
  };
}

/** Allow a request inside the running command: key, secret and decision commit together. */
export function stageKeyApproval(
  ctx: OwnerMutationContext,
  secrets: SecretsService,
  publicBaseUrl: string | undefined,
  row: KeyRequestRow,
  decider: KeyDecider,
  minted: MintedKey,
): void {
  const now = nowIso();
  assertDecidable(row, Date.parse(now));
  parseKeyExpiry(minted.payload.expiresAt, Date.parse(now));
  if (ctx.snapshot.setting(SECRETS_ENABLED_FLAG) !== '1')
    throw new ConflictError('The fleet secrets store is off, so the key has no place to go. Turn it on under Secrets.', 'secrets_disabled');
  const issued = stageIssuedKey(ctx, minted, now);
  const secret = secrets.stageCreate(ctx, {
    slug: row.secretSlug,
    name: minted.payload.name,
    value: minted.key,
    description: `App key for ${minted.payload.name}: ${row.purpose}\n${API_SURFACES[surfaceOfRequest(row)].label} API at ${keyAddresses(surfaceOfRequest(row), publicBaseUrl).base_url}. Asked for by ${row.agentName ?? 'an agent'}.`,
    tags: ['api-key'],
  }, now);
  ctx.write(async (tx) => {
    const patch = {
      status: 'approved',
      name: minted.payload.name,
      keyExpiresAt: minted.payload.expiresAt,
      decidedBy: decider.id,
      decidedVia: decider.via,
      decidedAt: now,
      keyId: issued().id,
      secretId: secret().id,
      updatedAt: now,
    };
    await tx.update(apiKeyRequests).set(patch).where(eq(apiKeyRequests.id, row.id));
    ctx.draft.upsert('apiKeyRequests', { ...row, ...patch });
  });
  adminAudit(ctx, 'api_key_request.approved', () => ({ id: row.id, key_id: issued().id, slug: row.secretSlug, admin_user_id: decider.id, via: decider.via }), now, row.hostId);
}

export function stageKeyDenial(ctx: OwnerMutationContext, row: KeyRequestRow, decider: KeyDecider, reason: string | null): void {
  const now = nowIso();
  assertDecidable(row, Date.parse(now));
  stageUpdate(ctx, 'apiKeyRequests', row.id, { status: 'denied', reason, decidedBy: decider.id, decidedVia: decider.via, decidedAt: now, updatedAt: now });
  adminAudit(ctx, 'api_key_request.denied', { id: row.id, admin_user_id: decider.id, via: decider.via }, now, row.hostId);
}

function assertDecidable(row: KeyRequestRow, now: number): void {
  const status = keyRequestStatus(row, now);
  if (status === 'expired') throw new ConflictError('This request expired unanswered. The agent has to ask again.', 'api_key_request_expired');
  if (status !== 'pending') throw new ConflictError(`This request was already ${status}`, 'api_key_request_decided');
}

/** The key a request gets, with what the operator changed; `payload` holds only its hash. */
export function mintRequestedKey(row: KeyRequestRow, decider: KeyDecider, approval: KeyApproval): MintedKey {
  return mintKey({
    name: approval.name === undefined ? row.name : requiredText(approval.name, 'name', NAME_MAX),
    engine: row.engine as Engine,
    adminUserId: decider.id,
    expiresAt: approval.expiresAt === undefined ? row.keyExpiresAt : approval.expiresAt,
    backendEngine: approval.backendEngine ?? null,
    source: approval.source ?? null,
    fallback: approval.fallback ?? null,
    providerKeyId: approval.providerKeyId ?? null,
  });
}

/** The operator answered elsewhere: the portal question about this request closes with it. */
function stageCloseQuestion(ctx: OwnerMutationContext, promptId: string | null): string | null {
  const prompt = promptId ? ctx.draft.table('agentPrompts').get(promptId) : undefined;
  if (!prompt || prompt.status !== 'open') return null;
  stageUpdate(ctx, 'agentPrompts', prompt.id, { status: 'expired', expiresAt: nowIso(), version: prompt.version + 1 });
  return prompt.sessionId;
}

export interface ApiKeyRequestsDeps {
  db: Database;
  keyring: Keyring;
  publicBaseUrl?: string;
}

export class ApiKeyRequestsService {
  private readonly secrets: SecretsService;
  constructor(private readonly deps: ApiKeyRequestsDeps) {
    this.secrets = new SecretsService({ db: deps.db, keyring: deps.keyring });
  }

  private get owner(): OwnerRuntime {
    return ownerRuntimeFor(this.deps.db);
  }
  private snapshot(): OwnerStateSnapshot {
    this.owner.assertOwner();
    return this.owner.state.snapshot();
  }

  /** Ask for a key. The same `request_id` returns the request it made. */
  async request(input: KeyRequestInput, caller: KeyRequestCaller): Promise<{ row: KeyRequestRow; created: boolean }> {
    const principal = caller.agent?.principal ?? `host:${caller.host.id}`;
    const now = nowIso();
    const wanted = {
      engine: API_SURFACES[input.api].keyEngine,
      name: requiredText(input.name, 'name', NAME_MAX),
      purpose: requiredText(input.purpose, 'purpose', PURPOSE_MAX),
      keyExpiresAt: input.expiresAt?.trim() || null,
    };
    const rawSlug = input.secretSlug?.trim() || defaultSecretSlug(wanted.name);
    const id = randomUUID();
    let created = false;
    let settled: KeyRequestRow | undefined;
    await mutateOwnerState(this.owner, {
      kind: 'api_key_request.create',
      principal,
      payload: { principal, requestId: input.requestId, ...wanted, slug: rawSlug },
      authorize: (state) => caller.agent?.revalidate(state),
      prepare: (ctx) => {
        const own = ctx.snapshot.table('apiKeyRequests').by('hostId', caller.host.id).filter((row) => row.principal === principal);
        const prior = own.find((row) => row.requestId === input.requestId);
        if (prior) {
          if (prior.engine !== wanted.engine || prior.purpose !== wanted.purpose || prior.secretSlug !== rawSlug.toLowerCase())
            throw new ConflictError('request_id was already used for another key request', 'request_id_conflict');
          settled = prior;
          return prior.id;
        }
        if (ctx.snapshot.setting(SECRETS_ENABLED_FLAG) !== '1')
          throw new NotFoundError('The fleet secrets store is disabled, so a key could not be handed over', 'secrets_disabled');
        parseKeyExpiry(wanted.keyExpiresAt, Date.parse(now));
        const host = ctx.snapshot.hosts.get(caller.host.id);
        const slug = this.secrets.assertSlugFree(ctx.snapshot, rawSlug);
        if (!secretInScope(parseSecretScope(host?.secretScope), slug))
          throw new ValidationError(`This host may not read a secret named '${slug}'. Choose a secret_slug inside its scope (secret_list shows it).`, { param: 'secret_slug' });
        const open = ctx.snapshot.table('apiKeyRequests').all().filter((row) => keyRequestStatus(row, Date.parse(now)) === 'pending');
        if (open.some((row) => row.secretSlug === slug))
          throw new ConflictError(`Another waiting key request already uses the slug '${slug}'`, 'secret_slug_taken');
        if (open.filter((row) => row.principal === principal).length >= KEY_REQUEST_MAX_OPEN)
          throw new ConflictError(`${KEY_REQUEST_MAX_OPEN} of your key requests are still waiting for the operator`, 'api_key_requests_full');
        const session = caller.agent ? ctx.snapshot.sessions.get(caller.agent.sessionId) : undefined;
        const address = caller.agent ? ctx.snapshot.table('agentBusAddresses').get(caller.agent.addressId) : undefined;
        const row: KeyRequestRow = {
          id,
          principal,
          requestId: input.requestId,
          hostId: caller.host.id,
          agentAddressId: caller.agent?.addressId ?? null,
          sessionId: session?.id ?? null,
          agentName: address?.launchName?.slice(0, 160) ?? null,
          ...wanted,
          secretSlug: slug,
          status: 'pending',
          promptId: caller.agent ? randomUUID() : null,
          decidedBy: null,
          decidedVia: null,
          decidedAt: null,
          reason: null,
          keyId: null,
          secretId: null,
          createdAt: now,
          updatedAt: now,
        };
        ctx.draft.upsert('apiKeyRequests', row);
        ctx.write(async (tx) => { await tx.insert(apiKeyRequests).values({ ...row }); });
        adminAudit(ctx, 'api_key_request.created', { id, name: row.name, engine: row.engine, slug }, now, row.hostId);
        settled = row;
        created = true;
        return id;
      },
    });
    if (created) wsPublisher.publish('api_key_request.changed', { id, status: 'pending' });
    return { row: settled!, created };
  }

  /** The caller's own requests, newest first. Another agent's id is not found. */
  listOwn(caller: KeyRequestCaller, id?: string): KeyRequestRow[] {
    const principal = caller.agent?.principal ?? `host:${caller.host.id}`;
    const rows = this.snapshot().table('apiKeyRequests').by('hostId', caller.host.id)
      .filter((row) => row.principal === principal && (id === undefined || row.id === id))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    if (id !== undefined && !rows.length) throw new NotFoundError('No such key request of yours', 'api_key_request_not_found');
    return rows.slice(0, 50);
  }

  /** What an agent may know about its request: no route, no key, no operator. */
  agentView(row: KeyRequestRow, now = Date.now()): Record<string, unknown> {
    const surface = surfaceOfRequest(row);
    const status = keyRequestStatus(row, now);
    return {
      id: row.id,
      status,
      api: surface,
      name: row.name,
      secret_slug: row.secretSlug,
      expires_at: row.keyExpiresAt,
      ...keyAddresses(surface, this.deps.publicBaseUrl),
      ...(row.reason ? { reason: row.reason } : {}),
      created_at: row.createdAt,
      decided_at: row.decidedAt,
    };
  }

  /** Waiting requests, oldest first, as the console shows them. */
  listPending(now = Date.now()): Array<Record<string, unknown>> {
    const snapshot = this.snapshot();
    return snapshot.table('apiKeyRequests').all()
      .filter((row) => keyRequestStatus(row, now) === 'pending')
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map((row) => ({
        id: row.id,
        api: surfaceOfRequest(row),
        name: row.name,
        purpose: row.purpose,
        secret_slug: row.secretSlug,
        expires_at: row.keyExpiresAt,
        agent_name: row.agentName,
        host_id: row.hostId,
        fqdn: snapshot.hosts.get(row.hostId)?.fqdn ?? null,
        created_at: row.createdAt,
        answer_by: new Date(Date.parse(row.createdAt) + KEY_REQUEST_TTL_MS).toISOString(),
      }));
  }

  /** The row an operator answers; unknown ids are 404 before anything is minted. */
  find(id: string): KeyRequestRow {
    const row = this.snapshot().table('apiKeyRequests').get(id);
    if (!row) throw new NotFoundError('No such key request', 'api_key_request_not_found');
    return row;
  }

  async approve(id: string, decider: KeyDecider, approval: KeyApproval = {}): Promise<KeyRequestRow> {
    const minted = mintRequestedKey(this.find(id), decider, approval);
    return this.decide('approve', id, minted.payload, (ctx, row) =>
      stageKeyApproval(ctx, this.secrets, this.deps.publicBaseUrl, row, decider, minted));
  }

  async deny(id: string, decider: KeyDecider, reason?: string | null): Promise<KeyRequestRow> {
    const text = reason?.trim() || null;
    if (text && text.length > REASON_MAX) throw new ValidationError(`reason must be at most ${REASON_MAX} characters`, { param: 'reason' });
    return this.decide('deny', id, { reason: text }, (ctx, row) => stageKeyDenial(ctx, row, decider, text));
  }

  private async decide(action: 'approve' | 'deny', id: string, payload: object, stage: (ctx: OwnerMutationContext, row: KeyRequestRow) => void): Promise<KeyRequestRow> {
    let sessionId: string | null = null;
    await mutateOwnerState(this.owner, {
      kind: `api_key_request.${action}`,
      payload: { id, ...payload } as Json,
      prepare: (ctx) => {
        const row = ctx.snapshot.table('apiKeyRequests').get(id);
        if (!row) throw new NotFoundError('No such key request', 'api_key_request_not_found');
        stage(ctx, row);
        sessionId = stageCloseQuestion(ctx, row.promptId);
        return null;
      },
    });
    if (sessionId) wsPublisher.publish('agent_portal.sessions.changed', { session_id: sessionId });
    const row = this.find(id);
    keyRequestDecided(row, this.deps.publicBaseUrl, this.deps.db);
    return row;
  }
}

// ── the agent's notice ─────────────────────────────────────────────────────

/** `noticeAddresses` of the agent messaging service. */
export type KeyRequestNotifier = (addressIds: string[], content: string, noticeId: string) => Promise<unknown>;
const notifiers = new Map<object, KeyRequestNotifier>();

/** Registers the bus sender for a database handle; returns the unregister function. */
export function registerKeyRequestNotifier(handle: object, notify: KeyRequestNotifier): () => void {
  notifiers.set(handle, notify);
  return () => { if (notifiers.get(handle) === notify) notifiers.delete(handle); };
}

export function keyRequestNotice(row: KeyRequestRow, publicBaseUrl: string | undefined): string {
  if (row.status !== 'approved')
    return `APIKEY/1 denied: the operator declined your app key request "${row.name}" (${row.id}).${row.reason ? ` Reason: ${row.reason}` : ''} Do not ask again for the same purpose. Informational; no reply needed.`;
  const at = keyAddresses(surfaceOfRequest(row), publicBaseUrl);
  return [
    `APIKEY/1 approved: your app key "${row.name}" (${row.id}) is in the fleet secret ${row.secretSlug}.`,
    `base_url: ${at.base_url}${at.sdk_base_url ? ` (Anthropic SDKs: ${at.sdk_base_url})` : ''}; models: ${at.models_url}`,
    `Run a command with it: cxx secret exec --env NAME=${row.secretSlug} -- COMMAND. Or read it with secret_get. Informational; no reply needed.`,
  ].join('\n');
}

/** After the commit: the console refreshes and the agent hears of it. Never throws. */
export function keyRequestDecided(row: KeyRequestRow, publicBaseUrl: string | undefined, handle: object): void {
  wsPublisher.publish('api_key_request.changed', { id: row.id, status: row.status });
  if (row.keyId !== null) {
    wsPublisher.publish('apikey.created', { id: row.keyId, engine: row.engine, name: row.name });
    wsPublisher.publish('secret.created', { id: row.secretId, slug: row.secretSlug });
  }
  const notify = notifiers.get(handle);
  if (notify && row.agentAddressId) void notify([row.agentAddressId], keyRequestNotice(row, publicBaseUrl), row.id).catch(() => {});
}
