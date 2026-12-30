import { quotaSnapshot } from './quota-observation.js';
import {persistAuditLog} from './audit-log.js';
import { ownerRuntimeFor, mutateOwnerState, type OwnerRuntime } from '../control-plane/state/runtime.js';
import { ownedAccount, ownedAccountUsable, ownedProviderSession, acquireOwnedProvider, releaseOwnedProvider, drainOwnedProviders, noteProviderRenewal, ownedRefreshRow, isLiveLease, leaseExpired, PROVIDER_LEASE_TTL_MS } from '../control-plane/streams/provider-leases.js';
import { readQuotaPolicy } from './quota-policy.js';
import { readQuotaExhaustion } from './quota-exhaustion.js';
import { readEarlyReset } from './quota-reset-early.js';
import { eq } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import { authCanonicalHeads, authPayloads, providerAccounts, providerAccountSessions } from '../db/schema.js';
import type { Keyring } from '../security/keyring.js';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../http/errors.js';
import { nowIso } from '../util/timestamp.js';
import { ENGINE_CLAUDE, type Engine } from '../util/engine.js';
import { selectGrokCredential } from './grok-auth.js';
import { credentialMetadata, inspectCredential } from './auth-generation.js';
import { credentialBodies, matchingCredentials } from './credential-history.js';
import { HOST_LOGIN_REJECTION_REASON, hostLoginRejectionHost, isHostLoginRejection } from './host-login-rejection.js';
import { loginHealth } from './account-login-health.js';
import { reservePercentOf } from './account-selection.js';
import { readClaudeUsageReadState } from './claude-usage-read.js';
import { claudeModelAccessStateOf, decisiveModelAccess } from './claude-model-access.js';
import { bankedResetViews, withBankedAdvice } from './banked-resets/view.js';
import { readEnginePace } from './quota-pace/cache.js';
import { type AcquireOptions } from './account-policy.js';
import { accountProof, proofInput } from './account-proof.js';
import { ownedAccountRenewal, serverRenewalEngines } from './account-renewal.js';
import { wsPublisher } from '../ws/publisher.js';
import { decrypt } from '../security/secret-box.js';
import { createRunnerValidationService } from './runner-validation.js';
import { readGrokUsage } from './grok-usage.js';
import { readKimiUsage } from './kimi-usage.js';
import { chatGptPlanName, claudePlanName, providerPlan } from './provider-plan.js';
import { claudeAccessToken, claudeIdentityValue, lookupClaudeIdentity, type ClaudeIdentityLookup } from './claude-identity.js';
import { kimiIdentityValue, lookupKimiIdentity, type KimiIdentityLookup } from './kimi-identity.js';
import { codexEmail, codexIdentityParts, codexIdentityValue, codexWorkspaceKey } from './codex-identity.js';
import { ApiError } from '../http/errors.js';
import { appendAuditLog } from './audit-log.js';
import { claudeUsageHostReportedAt } from './claude-usage-silence.js';
import { sha256Hex } from '../security/hash.js';

type Account = typeof providerAccounts.$inferSelect;
/** One warning per engine and interval when launches fall back to unproven accounts. */
const PROOF_FALLBACK_WARN_EVERY_MS = 10 * 60_000;
const proofFallbackWarned = new Map<string, number>();
function warnProofFallback(engine: Engine) {
  const now = Date.now();
  if (now - (proofFallbackWarned.get(engine) ?? 0) < PROOF_FALLBACK_WARN_EVERY_MS) return;
  proofFallbackWarned.set(engine, now);
  console.warn(`provider account: no ${engine} account is proven live; launch selection falls back to stored verification`);
}
/** One audit row per unresolved credential and outcome, not one per retry of the uploading host. */
const UNRESOLVED_AUDIT_EVERY_MS = 10 * 60_000;
const unresolvedAudits = new Map<string, number>();
const isDefaultLabel = (label: string) => /^(Claude|ChatGPT|Grok|Kimi Code)( account| \d+)?$/.test(label.trim());
const PROVIDER_LABELS: Record<Engine, string> = { codex: 'ChatGPT', claude: 'Claude', grok: 'Grok', kimi: 'Kimi Code' };
export function providerIdentity(auth: Record<string, unknown>, engine: Engine, resolved?: string | null): string | null {
  // Claude and Kimi credentials carry no identity; callers pass the value
  // their provider's profile lookup returned. Codex names workspace and seat.
  const value = resolved ?? (engine === 'codex' ? codexIdentityValue(auth) : engine === 'grok' ? selectGrokCredential(auth, true)?.native.user_id : auth.account_identity);
  return typeof value === 'string' && value.trim()
    ? sha256Hex(`${engine}:${value.trim()}`)
    : null;
}

/** Engines whose credentials name no owner: the server asks the provider's profile endpoint. */
const LOOKUP_ENGINES: ReadonlySet<Engine> = new Set<Engine>(['claude', 'kimi']);
type IdentityLookup = ClaudeIdentityLookup | KimiIdentityLookup;

/** The provider's answer for a credential of a lookup engine (`value` feeds `providerIdentity`). */
async function lookupProviderIdentity(
  auth: Record<string, unknown>,
  engine: Engine,
): Promise<{ lookup: IdentityLookup; value: string | null; email: string | null }> {
  if (engine === 'claude') {
    const lookup = await lookupClaudeIdentity(claudeAccessToken(auth));
    return lookup.status === 'resolved'
      ? { lookup, value: claudeIdentityValue(lookup.identity), email: lookup.identity.email }
      : { lookup, value: null, email: null };
  }
  if (engine === 'kimi') {
    const lookup = await lookupKimiIdentity(auth);
    return lookup.status === 'resolved'
      ? { lookup, value: kimiIdentityValue(lookup.identity), email: lookup.identity.email }
      : { lookup, value: null, email: null };
  }
  return { lookup: { status: 'skipped' }, value: null, email: null };
}

interface ListHeadMetadata {
  plan: string | null;
  email: string | null;
  kind: string | null;
  accessExpiresAt: string | null;
}

function readListMetadata(body: string | null | undefined, keyring: Keyring, engine: Engine): ListHeadMetadata | null {
  if (!body) return null;
  try {
    const auth = JSON.parse(decrypt(body, keyring)) as Record<string, unknown>;
    const identity = inspectCredential(auth, engine);
    return {
      plan: engine === 'claude' ? claudePlanName(auth) : null,
      email: engine === 'codex' ? codexEmail(auth) : null,
      kind: identity?.kind ?? null,
      accessExpiresAt: identity?.accessExpiresAt ?? null,
    };
  } catch {
    return null;
  }
}

interface ListHeadCacheEntry { id: number; generation: number | null; sha256: string; read: Promise<ListHeadMetadata | null> }
const listMetadata = new WeakMap<object, WeakMap<Keyring, Map<number, ListHeadCacheEntry>>>();

// Only derived fields survive a read. Verification timestamps and other unrelated owner
// publications do not change the body. Concurrent consumers share the head's pending SELECT.
function listHeadMetadata(
  owner: OwnerRuntime, db: Database, keyring: Keyring, accountId: number, engine: Engine,
  head: Pick<typeof authPayloads.$inferSelect, 'id' | 'generation' | 'sha256'>,
) {
  let keyrings = listMetadata.get(owner);
  if (!keyrings) listMetadata.set(owner, (keyrings = new WeakMap()));
  let cache = keyrings.get(keyring);
  if (!cache) keyrings.set(keyring, (cache = new Map()));
  const prior = cache.get(accountId);
  if (prior?.id === head.id && prior.generation === head.generation && prior.sha256 === head.sha256) return prior.read;
  if (!prior && cache.size >= owner.state.snapshot().accounts.size) {
    const accounts = owner.state.snapshot().accounts;
    for (const id of cache.keys()) {
      const account = accounts.get(id);
      if (!account || account.state === 'removed') cache.delete(id);
    }
  }
  const read = db.select({ body: authPayloads.body }).from(authPayloads).where(eq(authPayloads.id, head.id))
    .then(([row]) => readListMetadata(row?.body, keyring, engine));
  cache.set(accountId, { id: head.id, generation: head.generation, sha256: head.sha256, read });
  void read.catch(() => { if (cache.get(accountId)?.read === read) cache.delete(accountId); });
  return read;
}

export class ProviderAccountsService {
  constructor(
    private readonly db: Database,
    private readonly keyring: Keyring,
  ) {}

  async get(id: number, engine?: Engine): Promise<Account> {
    const owner = ownerRuntimeFor(this.db);
    const account = (owner.assertOwner(), ownedAccount(owner.state.snapshot(), id, engine));
    if (!account) throw new NotFoundError('Provider account not found');
    return account;
  }

  async canonicalId(id: number, engine: Engine): Promise<number> {
    const owner = ownerRuntimeFor(this.db);
    return ((owner.assertOwner(), ownedAccount(owner.state.snapshot(), id, engine)))?.id ?? id;
  }

  /** The live account whose credential history contains this canonical digest. */
  async accountOfDigest(engine: Engine, digest: string): Promise<number | undefined> {
    const owner = ownerRuntimeFor(this.db);
    owner.assertOwner();
    const accountId = owner.state
      .snapshot()
      .table('authPayloads')
      .all()
      .find((row) => row.engine === engine && row.sha256 === digest && row.accountId != null)?.accountId;
    return accountId == null ? undefined : await this.canonicalId(accountId, engine);
  }

  async resolveCandidate(
    auth: Record<string, unknown>,
    engine: Engine,
    target?: number,
    sourceHostId?: number | null,
    targetIsHint = false,
    enrollAccount = false,
  ): Promise<Account> {
    return (await this.resolveCandidateDetailed(auth, engine, target, sourceHostId, targetIsHint, enrollAccount)).account;
  }

  /**
   * Picks the account an uploaded credential belongs to. For Claude the server
   * resolves the provider identity through Anthropic's OAuth profile: a known
   * identity always routes to its own account (never rejected, so a late
   * rotation of a previous account still reaches it), and an unknown identity
   * enrolls a new account when `autoEnroll` permits it. A login Anthropic did
   * not name is filed only where that cannot merge two subscriptions: under
   * the account that already holds the exact token, or under the sole account.
   * In a pool, for an enrollment and for an operator replacement it is refused
   * with a retryable 503 `account_identity_unavailable`; the caller's lease or
   * saved account is never taken as proof.
   */
  async resolveCandidateDetailed(
    auth: Record<string, unknown>,
    engine: Engine,
    target?: number,
    sourceHostId?: number | null,
    targetIsHint = false,
    enrollAccount = false,
    autoEnroll = true,
  ): Promise<{ account: Account; created: boolean }> {
    const owner=ownerRuntimeFor(this.db);owner.assertOwner();
    const identity = inspectCredential(auth, engine);
    if (!identity) throw new ValidationError('payload contains no usable auth tokens');
    const { lookup, value: lookedUp, email } = await lookupProviderIdentity(auth, engine);
    const profile = email ? { email } : null;
    const identityKey = providerIdentity(auth, engine, lookedUp);
    // A Claude or Kimi OAuth login whose owner the provider did not name (refused or unreachable).
    const unresolved = !identityKey && (lookup.status === 'unidentifiable' || lookup.status === 'unavailable');
    // Codex: the workspace-only key every account had before seats were told apart.
    const codexSeat = engine === 'codex' ? codexIdentityParts(auth) : null;
    const legacyCodexKey = engine === 'codex' && codexSeat?.user ? codexWorkspaceKey(auth) : null;
    let accounts = (
      owner.state.snapshot().accounts.by('engine',engine)
    ).filter((a) => !a.mergedIntoAccountId);
    // A legacy head can be backfilled after schema migration on fresh installs.
    if (!accounts.length) {
      const legacy = await createRunnerValidationService({
        db: this.db,
        keyring: this.keyring,
      }).resolveCanonicalPayload(engine);
      if (legacy && !legacy.accountId) {
        await this.createOwnedAccount(engine,null,legacy.id,legacy.generation??null,`${PROVIDER_LABELS[engine]} 1`);
        accounts=owner.state.snapshot().accounts.by('engine',engine).filter(a=>!a.mergedIntoAccountId);
      }
    }
    // The account heads and the rows that hold this very credential, never the whole ledger.
    const metadata = this.keyring.all().map((k) => credentialMetadata(identity, k));
    const headIds = accounts.flatMap((a) => a.payloadId ?? []);
    const related = await matchingCredentials(this.db, engine, {
      ids: headIds,
      access: metadata.map((m) => m.accessFingerprint),
      refresh: metadata.flatMap((m) => m.refreshFingerprint ?? []),
      unfingerprinted: true,
    });
    const bodies = await credentialBodies(this.db, related.filter((row) => headIds.includes(row.id) || !row.fingerprintKid).map((row) => row.id));
    const history = related.map((row) => ({ ...row, body: bodies.get(row.id) ?? null }));
    const resolvedHeads = new Map<number, string | null>();
    const headIdentity = (a: Account): string | null => {
      const head = history.find((r) => r.id === a.payloadId);
      try {
        return head?.body ? providerIdentity(JSON.parse(decrypt(head.body, this.keyring)), engine) : null;
      } catch {
        return null;
      }
    };
    const accountIdentity = (a: Account): string | null => {
      if (resolvedHeads.has(a.id)) return resolvedHeads.get(a.id)!;
      if (a.identityKey && !a.identityKey.startsWith('credential:')) return a.identityKey;
      return headIdentity(a);
    };
    // Accounts enrolled before identity detection: ask who their head belongs to.
    // Only the provider's refusal proves a head has no identity to compare; a
    // lookup that failed leaves the account unproven, and nothing is filed
    // under an unproven account on the strength of a binding.
    const unprovenHeads = new Set<number>();
    if (LOOKUP_ENGINES.has(engine) && identityKey) {
      for (const a of accounts) {
        if (a.state === 'removed' || (a.identityKey && !a.identityKey.startsWith('credential:'))) continue;
        const head = history.find((r) => r.id === a.payloadId);
        let resolved: string | null = null;
        try {
          const headAuth = head?.body ? (JSON.parse(decrypt(head.body, this.keyring)) as Record<string, unknown>) : null;
          const headLookup = headAuth ? await lookupProviderIdentity(headAuth, engine) : null;
          if (headLookup?.value) resolved = providerIdentity({}, engine, headLookup.value);
          else if (headLookup?.lookup.status === 'unavailable') unprovenHeads.add(a.id);
        } catch {
          resolved = null;
        }
        resolvedHeads.set(a.id, resolved);
      }
    }
    // Codex accounts were keyed by their workspace alone before seats were
    // told apart. Such an account is this seat's unless its own head names
    // another seat; the first upload records the seat key on it.
    const codexUpgrade = new Set<number>();
    if (legacyCodexKey && identityKey && !accounts.some((a) => a.identityKey === identityKey)) {
      for (const a of accounts) {
        const stored = a.identityKey && !a.identityKey.startsWith('credential:') ? a.identityKey : null;
        const own = headIdentity(a);
        if ((stored ?? own) !== legacyCodexKey) continue;
        if (own && own !== legacyCodexKey && own !== identityKey) {
          resolvedHeads.set(a.id, own);
          continue;
        }
        resolvedHeads.set(a.id, identityKey);
        if (stored === legacyCodexKey) codexUpgrade.add(a.id);
      }
    } else if (engine === 'codex' && identityKey && codexSeat?.workspace && !codexSeat.user) {
      // A login that names only its workspace belongs to the one seat account
      // of that workspace, if there is exactly one.
      const workspace = codexWorkspaceKey(auth);
      const seats = accounts.filter((a) => {
        const head = history.find((r) => r.id === a.payloadId);
        try {
          return !!head?.body && accountIdentity(a) !== identityKey && codexWorkspaceKey(JSON.parse(decrypt(head.body, this.keyring))) === workspace;
        } catch {
          return false;
        }
      });
      if (seats.length === 1 && !accounts.some((a) => accountIdentity(a) === identityKey)) resolvedHeads.set(seats[0]!.id, identityKey);
    }
    const matches = history.filter((r) => {
      if (
        metadata.some(
          (m) =>
            m.fingerprintKid === r.fingerprintKid &&
            (m.accessFingerprint === r.accessFingerprint ||
              (m.refreshFingerprint !== null && m.refreshFingerprint === r.refreshFingerprint)),
        )
      )
        return true;
      if (r.fingerprintKid || !r.body) return false;
      try {
        const old = inspectCredential(JSON.parse(decrypt(r.body, this.keyring)), engine);
        return (
          !!old &&
          (old.access === identity.access || (!!identity.refresh && old.refresh === identity.refresh))
        );
      } catch {
        return false;
      }
    });
    // Pre-migration history is deliberately unassigned. Prefer an attributed
    // occurrence of the same credential over an older unassigned login.
    const matched =
      matches.find((r) => accounts.some((a) => a.id === r.accountId || a.payloadId === r.id)) ?? matches[0];
    const key =
      identityKey ?? `credential:${credentialMetadata(identity, this.keyring.active()).pairFingerprint}`;
    // Migrated heads have no identity_key yet. Their native identity still
    // identifies the same subscription across a completely new login.
    const live = (a: Account) => a.state !== 'removed';
    let account = identityKey ? accounts.filter(live).find((a) => accountIdentity(a) === identityKey) : undefined;
    const refusal = { engine, sourceHostId: sourceHostId ?? null, target: target ?? null, strict: target !== undefined && !targetIsHint, enroll: enrollAccount, pool: accounts.filter(live).length };
    if (unresolved) {
      // The exact access or refresh token is already filed under this account:
      // that is proof, whatever the uploading session is bound to.
      const lineage = accounts.find((a) => a.id === matched?.accountId || a.payloadId === matched?.id);
      if (lineage && sourceHostId != null)
        return { account: await this.claimIdentity(lineage, null, null, sourceHostId), created: false };
      if (!lineage) {
        const requested = target !== undefined && !targetIsHint && sourceHostId == null ? await this.get(target, engine) : undefined;
        // Kimi hosts never upload rotations (the server is the single
        // refresher), only new logins: one Kimi cannot name may belong to
        // another person, so it is never filed under the sole account either
        // (operator decision 2026-11-28); the host retries later.
        if (enrollAccount || refusal.pool > 1 || (engine === 'kimi' && refusal.pool > 0) || (requested && accountIdentity(requested)))
          throw await this.identityUnavailable(identity, lookup, refusal);
        // A sole account keeps taking its rotations while Anthropic is unreachable.
        await this.auditUnresolved(identity, lookup, refusal, 'legacy_rules');
      }
    }
    if (identityKey) {
      // A removed account stays removed until somebody enrolls it again on
      // purpose (`enroll: true`, the admin console or a seed command). A host
      // that still holds its login must not bring it back by syncing.
      const retired = !account && accounts.some((a) => a.state === 'removed' && accountIdentity(a) === identityKey);
      if (retired && !enrollAccount && sourceHostId != null) throw new ConflictError('Account is retired', 'account_removed');
      // An operator replacing one account's credentials gets a refusal, not a
      // silent move to another account, when the login belongs elsewhere.
      if (target !== undefined && sourceHostId == null && !targetIsHint) {
        const requested = await this.get(target, engine);
        const requestedIdentity = accountIdentity(requested);
        if (requestedIdentity && requestedIdentity !== identityKey)
          throw new ConflictError('Credentials belong to a different account', 'account_identity_mismatch');
        if (!requestedIdentity && unprovenHeads.has(requested.id))
          throw await this.identityUnavailable(identity, { status: 'unavailable', reason: 'account_head' }, refusal);
      }
      // Explicit enrollment: the tombstone gives its identity back before it is claimed again.
      if (retired) await this.releaseRetiredIdentity(identityKey, accounts);
      // Same login family whose identity was never recorded.
      const lineage = accounts.find((a) => a.id === matched?.accountId || a.payloadId === matched?.id);
      if (!account && lineage && !accountIdentity(lineage)) account = lineage;
      // The login matches no known identity, but an account whose own identity
      // could not be established just now may be its owner.
      if (!account && unprovenHeads.size)
        throw await this.identityUnavailable(identity, { status: 'unavailable', reason: 'account_head' }, refusal);
      if (!account && target !== undefined) {
        const requested = await this.get(target, engine);
        // Without a provable identity for the target, keep the previous behaviour.
        if (!accountIdentity(requested)) account = requested;
      }
      // Claude enrolls an unknown identity implicitly on a secure host. Every
      // other engine enrolls one only on purpose (`enroll: true`, the admin
      // console, a seed command); a plain host sync never adds an account.
      const implicit = engine === 'claude' ? autoEnroll : autoEnroll && sourceHostId == null;
      if (!account && !enrollAccount && !implicit) {
        const existing = accounts.filter((a) => a.state !== 'removed' && a.state !== 'removing');
        if (existing.length && existing.every((a) => accountIdentity(a))) {
          if (engine !== 'claude' && autoEnroll)
            throw new ConflictError(
              `This login belongs to a ${PROVIDER_LABELS[engine]} account that is not in the pool; enroll it explicitly (accounts add, or Add account in the admin console)`,
              'account_enroll_required',
            );
          throw new ForbiddenError(
            'This host may not enroll another provider account; use a secure host or the admin console',
            'account_enroll_insecure_host',
          );
        }
        if (existing.length === 1) account = existing[0];
        else if (existing.length > 1)
          throw new ConflictError(
            'Credentials of an unknown account require an explicit enrollment',
            'account_assignment_required',
          );
      }
      if (account)
        return {
          account: await this.claimIdentity(account, identityKey, profile, sourceHostId, codexUpgrade.has(account.id) ? legacyCodexKey : null),
          created: false,
        };
      if (engine !== 'claude' && matched?.supersededAt)
        throw new ConflictError('Historical credentials cannot enroll a new account', 'account_history_unassigned');
      await this.releaseRetiredIdentity(identityKey, accounts);
      const providerEmail = profile?.email?.slice(0, 254) ?? null;
      return { account: await this.createOwnedAccount(engine, identityKey, null, null, profile?.email ?? `${PROVIDER_LABELS[engine]} account`, providerEmail), created: true };
    }
    account ??= accounts.find((a) => a.id === matched?.accountId || a.payloadId === matched?.id);
    account ??= accounts.find((a) => a.identityKey === key);
    // Grok names a subscription only by the login's `user_id`. A login without
    // one (native profile enrichment failed) may be another person's, and Grok
    // hosts never upload rotations (the server is the single refresher), so it
    // is not filed under the sole attributed account, nor enrolled as a new one
    // next to existing accounts. Retrying the same login cannot help: 409.
    // An operator's explicit target and a pool of unattributed legacy accounts
    // keep the rules below. A host's account hint or session binding is no
    // proof, so this runs before the target is applied; a known credential of
    // the account (same lineage) still is.
    const operatorTarget = target !== undefined && sourceHostId == null && !targetIsHint;
    if (engine === 'grok' && !identityKey && !account && !operatorTarget) {
      const live = accounts.filter((a) => a.state !== 'removed');
      if (enrollAccount ? live.length > 0 : live.some((a) => accountIdentity(a))) {
        await this.auditUnresolved(identity, { status: 'unidentifiable' }, refusal, 'refused');
        throw new ConflictError(
          'This Grok login names no user, so it cannot be matched to a subscription; nothing was stored. Run cgx login again.',
          'account_identity_missing',
        );
      }
    }
    if (target !== undefined) {
      const requested = await this.get(target, engine);
      const requestedIdentity = accountIdentity(requested);
      const different =
        (account && account.id !== requested.id) ||
        (identityKey && requestedIdentity && identityKey !== requestedIdentity);
      if (different && !targetIsHint) {
        throw new ConflictError('Credentials belong to a different account', 'account_identity_mismatch');
      }
      if (!different) account = requested;
    }
    if (!account && !enrollAccount) {
      const existing = accounts.filter((a) => a.state !== 'removed' && a.state !== 'removing');
      // OAuth tokens identify a login/rotation, not a provider account. With
      // no contrary provider identity, the only account owns this upload.
      if (
        existing.length === 1 &&
        (!identityKey || !accountIdentity(existing[0]!) || accountIdentity(existing[0]!) === identityKey)
      )
        account = existing[0];
      else if (!identityKey && existing.length > 1)
        throw new ConflictError(
          'Opaque credentials require an account assignment; use Add account to enroll another account',
          'account_assignment_required',
        );
    }
    if (!account && matched?.supersededAt)
      throw new ConflictError(
        'Historical credentials cannot enroll a new account',
        'account_history_unassigned',
      );
    if (account) return { account: await this.claimIdentity(account, identityKey, null, sourceHostId), created: false };
    return { account: await this.createOwnedAccount(engine,key,null,null,`${PROVIDER_LABELS[engine]} account`), created: true };
  }

  /**
   * Records that a login could not be attributed. Metadata only: no token
   * material and no fingerprint leaves this process.
   */
  private async auditUnresolved(
    credential: NonNullable<ReturnType<typeof inspectCredential>>,
    lookup: IdentityLookup,
    context: { engine: Engine; sourceHostId: number | null; target: number | null; strict: boolean; enroll: boolean; pool: number },
    outcome: 'refused' | 'legacy_rules',
  ): Promise<void> {
    const now = Date.now();
    const key = `${outcome}:${credentialMetadata(credential, this.keyring.active()).pairFingerprint}`;
    const last = unresolvedAudits.get(key);
    if (last !== undefined && now - last < UNRESOLVED_AUDIT_EVERY_MS) return;
    for (const [seen, at] of unresolvedAudits) if (now - at >= UNRESOLVED_AUDIT_EVERY_MS) unresolvedAudits.delete(seen);
    unresolvedAudits.set(key, now);
    try {
      await appendAuditLog(this.db, {
        hostId: context.sourceHostId,
        action: 'provider_account.identity_unresolved',
        details: JSON.stringify({
          engine: context.engine,
          lookup: lookup.status,
          reason: lookup.status === 'unavailable' ? lookup.reason : null,
          outcome,
          account_id: context.target,
          session_bound: context.strict && context.sourceHostId != null,
          enroll: context.enroll,
          accounts: context.pool,
        }),
        createdAt: nowIso(),
      });
    } catch (error) {
      console.warn('provider account: identity audit failed', error instanceof Error ? error.message : String(error));
    }
  }

  /** The fail-closed answer for a login nobody could attribute. Retryable: local credentials stay as they are. */
  private async identityUnavailable(
    credential: NonNullable<ReturnType<typeof inspectCredential>>,
    lookup: IdentityLookup,
    context: { engine: Engine; sourceHostId: number | null; target: number | null; strict: boolean; enroll: boolean; pool: number },
  ): Promise<ApiError> {
    await this.auditUnresolved(credential, lookup, context, 'refused');
    return new ApiError(
      'The provider could not confirm which account these credentials belong to; nothing was stored. Keep the local credentials and retry.',
      { status: 503, code: 'account_identity_unavailable', type: 'service_unavailable', headers: { 'retry-after': '30' } },
    );
  }

  /** Retirement checks plus first recording of a provider identity on an account. */
  private async claimIdentity(
    account: Account,
    identityKey: string | null,
    profile: { email: string | null } | null,
    sourceHostId?: number | null,
    /** A stored key this identity supersedes (a Codex workspace key that now names its seat). */
    replaces: string | null = null,
  ): Promise<Account> {
    const owner=ownerRuntimeFor(this.db);
    if (account.state === 'removed') throw new ConflictError('Account is retired', 'account_removed');
    if (account.state === 'removing') {
      const live =
        sourceHostId == null
          ? []
          : owner.state.snapshot().table('providerAccountSessions').by('accountId',account.id).filter(r=>r.hostId===sourceHostId&&isLiveLease(r));
      if (!live.length) throw new ConflictError('Account is retired', 'account_removed');
    }
    const replaceable = (key: string | null | undefined) => !key || key.startsWith('credential:') || (!!replaces && key === replaces);
    // The provider's e-mail is kept beside the label, so a custom label ("Private") still says which login it is.
    const providerEmail = profile?.email ? profile.email.slice(0, 254) : (account.providerEmail ?? null);
    if (identityKey && account.identityKey !== identityKey && replaceable(account.identityKey)) {
      // Default labels become the account's e-mail once the identity is known.
      const label = profile?.email && isDefaultLabel(account.label) ? profile.email : account.label;
      const id=account.id;await mutateOwnerState(owner,{kind:'provider.account.identify',payload:{id,identityKey,label},prepare({snapshot,draft,write}){
              const current=snapshot.accounts.get(id);if(!current||current.state==='removed')throw new ConflictError('Account is retired','account_removed');
              if(current.identityKey!==identityKey&&!replaceable(current.identityKey))throw new ConflictError('Account identity changed','account_identity_mismatch');
              const updatedAt=nowIso();draft.upsert('providerAccounts',{...current,identityKey,label,providerEmail,updatedAt});write(tx=>tx.update(providerAccounts).set({identityKey,label,providerEmail,updatedAt}).where(eq(providerAccounts.id,id)));return null;
            }});
      return { ...account, identityKey, label, providerEmail };
    }
    // Same identity, but the e-mail is new to this account (enrolled before it was kept, or changed at the provider).
    if (identityKey && account.identityKey === identityKey && providerEmail !== (account.providerEmail ?? null)) {
      const id=account.id;await mutateOwnerState(owner,{kind:'provider.account.identify',payload:{id,providerEmail},prepare({snapshot,draft,write}){
              const current=snapshot.accounts.get(id);if(!current||current.state==='removed'||current.identityKey!==identityKey)return null;
              draft.upsert('providerAccounts',{...current,providerEmail});write(tx=>tx.update(providerAccounts).set({providerEmail}).where(eq(providerAccounts.id,id)));return null;
            }});
      return { ...account, providerEmail };
    }
    return account;
  }

  /** A retired account must not block re-enrolling the same subscription. */
  private async releaseRetiredIdentity(identityKey: string, accounts: Account[]) {
    const retired = accounts.find((a) => a.state === 'removed' && a.identityKey === identityKey);
    if (!retired) return;
    const owner=ownerRuntimeFor(this.db);
    await mutateOwnerState(owner,{kind:'provider.account.identify',payload:{id:retired.id,identityKey:null},prepare({snapshot,draft,write}){
          const current=snapshot.accounts.get(retired.id);if(!current||current.state!=='removed')return null;
          const updatedAt=nowIso();draft.upsert('providerAccounts',{...current,identityKey:null,updatedAt});write(tx=>tx.update(providerAccounts).set({identityKey:null,updatedAt}).where(eq(providerAccounts.id,retired.id)));return null;
        }});return;
  }

  private async createOwnedAccount(engine:Engine,identityKey:string|null,payloadId:number|null,generation:number|null,label:string,providerEmail:string|null=null):Promise<Account>{
    const owner=ownerRuntimeFor(this.db);
    const result=await mutateOwnerState(owner,{kind:'provider.account.enroll',payload:{engine,identityKey,payloadId,generation,label},prepare({snapshot,draft,write}){
      const duplicate=snapshot.accounts.by('engine',engine).find(a=>identityKey?a.identityKey===identityKey:!a.mergedIntoAccountId);
      if(duplicate){if(['removed','removing'].includes(duplicate.state))throw new ConflictError('Account is retired','account_removed');return {id:duplicate.id};}
      const now=nowIso();const values={engine,label,identityKey,providerEmail,mergedIntoAccountId:null,state:'enabled',payloadId,generation,lastSelectedAt:null,reservePercent:0,cvpVerified:0,createdAt:now,updatedAt:now};
      let id=0;write(async tx=>{
        const inserted=await tx.insert(providerAccounts).values(values).$returningId();id=Number(inserted[0]?.id);if(!id)throw new Error('Account insert returned no identity');draft.upsert('providerAccounts',{...values,id});
        if(payloadId!==null){
          const payload=snapshot.table('authPayloads').get(payloadId);if(!payload||payload.engine!==engine||payload.accountId!==null)throw new ConflictError('Legacy credential changed');
          await tx.update(authPayloads).set({accountId:id}).where(eq(authPayloads.id,payloadId));draft.upsert('authPayloads',{...payload,accountId:id});
          if(!snapshot.table('authCanonicalHeads').has(engine)){const head={engine,payloadId,generation:generation??0,updatedAt:now};await tx.insert(authCanonicalHeads).values(head);draft.upsert('authCanonicalHeads',head);}
        }
      });return ()=>({id});
    }});
    return this.get((result as {id:number}).id,engine);
  }

  /**
   * Account rows for the console and the pool. `loginCheckMaxAgeMs` bounds how
   * old a verification may be for `login_health: ok` without a proof (the
   * route passes the verification worker's longest re-check interval + grace).
   *
   * A listing never writes: removing accounts are retired by the write paths
   * (`update`, `release`, `acquire`) and the provider drain worker.
   *
   * `decryptBodies: false` never reads a credential body (companion
   * `GET /companion/v1/accounts`). What only a body can answer then falls
   * back to metadata: no Claude plan name, the Codex e-mail only from the
   * `provider_email` column, and a Claude/Codex head without credential kind
   * or access expiry counts as an OAuth login of unknown expiry, so it reads
   * `login_health: unchecked`, never `ok`. It defaults to `true`, which is
   * the console's listing unchanged.
   */
  async list(engine?: Engine, options: { loginCheckMaxAgeMs?: number; decryptBodies?: boolean; includeLoginEmail?: boolean } = {}) {
    const decryptBodies = options.decryptBodies !== false;
    const nowMs = Date.now();
    const owner=ownerRuntimeFor(this.db); owner.assertOwner();
    const accountTable = owner.state.snapshot().accounts;
    const accounts = [...(engine ? accountTable.by('engine', engine) : accountTable.all())].sort((a,b)=>a.id-b.id);
    const sessionTable = owner.state.snapshot().table('providerAccountSessions');
    const sessions = (engine ? sessionTable.by('engine', engine) : sessionTable.all()).filter(r=>isLiveLease(r,nowMs));
    const sessionsByAccount = new Map<number, (typeof sessions)[number][]>();
    for (const session of sessions) {
      const group = sessionsByAccount.get(session.accountId);
      if (group) group.push(session);
      else sessionsByAccount.set(session.accountId, [session]);
    }
    // Banked resets are compared across the whole Claude pool (likely_new_grant).
    const claudePool = accounts.filter((a) => a.engine === 'claude' && a.state !== 'removed' && !a.mergedIntoAccountId).map((a) => a.id);
    const banked = await bankedResetViews(this.db, claudePool, nowMs);
    // The engines whose resting logins the server renews itself (account-renewal.ts).
    const renewing = new Set<string>(serverRenewalEngines(owner.state.snapshot()));
    // When to spend them, from the cached Claude pace (never computed here).
    const bankedAdvice = readEnginePace('claude')?.banked?.advice ?? {};
    return Promise.all(
      accounts
        .filter((a) => a.state !== 'removed')
        .map(async (a) => {
          const payload = (a.payloadId ? owner.state.snapshot().table('authPayloads').get(a.payloadId) : [...owner.state.snapshot().table('authPayloads').by('accountId',a.id)].sort((a,b)=>b.id-a.id)[0]);
          const usage = await this.usage(a.id, a.engine as Engine);
          let plan = 'plan' in usage ? usage.plan : providerPlan(null, 'claude_login', null);
          // Credential metadata columns first; the body only where they cannot answer
          // (Claude plan, the Codex id-token e-mail, legacy heads without metadata).
          let accessExpiresAt: string | null = payload?.accessExpiresAt ?? null;
          let credentialKind: string | null = payload?.credentialKind ?? null;
          let codexLoginEmail: string | null = null;
          const needsCredential = (a.engine === 'claude' || a.engine === 'codex') && !credentialKind
            || a.engine === 'codex' && !accessExpiresAt && credentialKind !== 'api_key';
          const needsDisplay = a.engine === 'claude' && payload?.verificationState === 'verified'
            || a.engine === 'codex' && options.includeLoginEmail !== false && !a.providerEmail;
          const needsBody = decryptBodies && (needsCredential || needsDisplay);
          if (needsBody && payload) {
            const meta = await listHeadMetadata(owner, this.db, this.keyring, a.id, a.engine as Engine, payload);
            if (meta) {
              if (a.engine === 'claude' && payload.verificationState === 'verified') plan = providerPlan(meta.plan, 'claude_login', payload.createdAt);
              accessExpiresAt ??= meta.accessExpiresAt;
              credentialKind ??= meta.kind;
              codexLoginEmail = meta.email;
            }
          }
          // Without the body a Claude/Codex head lacking metadata cannot be told from an API key: judged as OAuth of unknown expiry.
          const unknownHead = !decryptBodies && !!payload && (a.engine === 'claude' || a.engine === 'codex') && (credentialKind === null || accessExpiresAt === null) && credentialKind !== 'api_key';
          // A host reported that the provider refused this login's refresh:
          // only a new login repairs it, which is what `login_required` says.
          const loginRejected =
            a.engine === 'claude' && payload?.verificationState === 'failed' && isHostLoginRejection(payload.verificationReason);
          const refresh = ownedRefreshRow(owner.state.snapshot(), a);
          const refreshState = loginRejected ? 'login_required' : ['grok','kimi'].includes(a.engine) ? refresh?.state ?? 'idle' : null;
          const verificationState = payload?.verificationState ?? 'pending';
          const verificationCheckedAt = payload?.verificationCheckedAt ?? null;
          const refreshExpiresAt = payload?.refreshExpiresAt ?? null;
          // Whether this login is proven to work right now: the condition for
          // making the account the target of a move (account-proof.ts).
          const input = proofInput(a.state, { ...payload, credentialKind }, refreshState, accessExpiresAt ?? (unknownHead ? '' : null));
          const proof = accountProof(input, nowMs);
          const health = loginHealth(
            { ...input, hasHead: !!payload, refreshExpiresAt },
            nowMs,
          );
          const providerEmail = a.providerEmail ?? codexLoginEmail ?? (a.label.includes('@') ? a.label : null);
          return {
            id: a.id,
            engine: a.engine,
            label: a.label,
            /** Same value as `provider_email`; kept for older consoles. */
            email: providerEmail,
            provider_email: providerEmail,
            identity_known: !!a.identityKey && !a.identityKey.startsWith('credential:'),
            state: a.state,
            ...(['grok','kimi'].includes(a.engine) ? { refresh_state: refresh?.state ?? 'idle', refresh_error: refresh?.errorCode ?? null } : {}),
            ...(loginRejected ? { refresh_state: 'login_required', refresh_error: HOST_LOGIN_REJECTION_REASON } : {}),
            login_health: health,
            login_checked_at: verificationCheckedAt,
            login_rejected_at: loginRejected ? verificationCheckedAt : null,
            login_rejected_host: loginRejected ? hostLoginRejectionHost(payload?.verificationReason) : null,
            proven: proof.proven,
            proof_gap: proof.gap,
            /** The server's planned renewal of a resting Claude/Codex login, or null (account-renewal.ts). */
            renewal: ownedAccountRenewal(owner.state.snapshot(), a, { renewing, credentialKind, accessExpiresAt, refreshExpiresAt, proofGap: proof.gap }, nowMs),
            access_expires_at: accessExpiresAt,
            refresh_expires_at: refreshExpiresAt,
            last_refresh: payload?.lastRefresh ?? null,
            verification_state: verificationState,
            verification_reason: payload?.verificationReason ?? null,
            verification_checked_at: verificationCheckedAt,
            generation: a.generation,
            created_at: a.createdAt,
            updated_at: a.updatedAt,
            last_selected_at: a.lastSelectedAt,
            /** Quota reserve (0-50 %): points of the subscription kept for the operator (`reservedScore`). */
            reserve_percent: reservePercentOf(a.reservePercent),
            /** Claude: the organization is CVP-verified and may serve Mythos (model-entitlements.ts); false elsewhere. */
            cvp_verified: a.engine === ENGINE_CLAUDE && !!a.cvpVerified,
            /**
             * Claude: what Anthropic's model list said for the current head (claude-model-access.ts), or null
             * when there is no decisive reading yet; while set, the flag follows it and the switch is read-only.
             */
            ...(a.engine === ENGINE_CLAUDE ? { cvp_detection: decisiveModelAccess(a, claudeModelAccessStateOf(owner.state.snapshot(), a.id)) } : {}),
            usage,
            quota_snapshot: await quotaSnapshot(this.db, a.id, a.engine as Engine),
            quota_policy: (await readQuotaPolicy(this.db, a.engine as Engine, a.id)).effective,
            quota_exhausted: await readQuotaExhaustion(this.db, a.id),
            // A reset before the window's schedule, detected within the last day (quota-reset-early.ts).
            early_reset: await readEarlyReset(this.db, a.id),
            ...(a.engine === 'claude' ? { banked_resets: withBankedAdvice(a.id, banked.get(a.id) ?? null, bankedAdvice) } : {}),
            plan,
            sessions: (sessionsByAccount.get(a.id) ?? [])
              .map((s) => ({
                id: s.id,
                host_id: s.hostId,
                expires_at: s.expiresAt,
                scope_id: s.scopeId,
                binding_generation: s.bindingGeneration ?? 1,
                desired_account_id: s.desiredAccountId ?? null,
                /** The model this lease's launch last reported (migration 0231), or null. */
                model: s.model ?? null,
                // A Claude session that ran for hours on a host that sent no usage report since is named (`silentUsageHosts`).
                since: s.createdAt ?? null,
                host_reported_at: a.engine === 'claude' ? claudeUsageHostReportedAt(owner.state.snapshot(), s.hostId) : null,
              })),
          };
        }),
    );
  }

  async usage(accountId: number, engine: Engine, reader: Pick<Database, 'select'> = this.db) {
    const now = Date.now();
    const owner = ownerRuntimeFor(reader); owner.assertOwner();
    if (engine === 'grok') return readGrokUsage(reader, accountId);
    if (engine === 'kimi') return readKimiUsage(reader, accountId);
    if (engine === 'claude') {
      const rows = [...owner.state.snapshot().table('claudeUsageSnapshots').by('accountId',accountId)].sort((a,b)=>b.id-a.id).slice(0,1);
      const r = rows[0];
      const read = await readClaudeUsageReadState(reader, accountId);
      return {
        fetched_at: r?.fetchedAt ?? null,
        stale: !r || now - Date.parse(r.fetchedAt) > 600_000,
        // `statusline` (a running session) or `server_read` (claude-usage-read.ts).
        source: r?.source ?? null,
        // The server's last read after a reset, while it still applies to the newest reading.
        server_read: read && r && read.row_id === r.id ? { outcome: read.outcome, at: read.attempted_at, reason: read.reason } : null,
        short_used_percent: r?.fiveHourUsedPercent ?? null,
        short_resets_at: r?.fiveHourResetsAt ?? null,
        short_limit_seconds: r?.fiveHourUsedPercent != null ? 18000 : null,
        weekly_used_percent: r?.sevenDayUsedPercent ?? null,
        weekly_resets_at: r?.sevenDayResetsAt ?? null,
        weekly_limit_seconds: r?.sevenDayUsedPercent != null ? 604800 : null,
      };
    }
    const rows = [...owner.state.snapshot().table('chatgptUsageSnapshots').by('accountId',accountId)].filter(r=>r.status==='ok').sort((a,b)=>b.id-a.id).slice(0,1);
    const r = rows[0];
    // Provider slots can swap meaning or disappear. Keep each reading with
    // its own duration; a second weekly window must never become "short".
    const windows = [
      { used: r?.primaryUsedPercent, reset: r?.primaryResetAt, limit: r?.primaryLimitSeconds },
      { used: r?.secondaryUsedPercent, reset: r?.secondaryResetAt, limit: r?.secondaryLimitSeconds },
    ];
    const short = windows.find((window) => window.used != null && (window.limit ?? 0) < 604800);
    const weekly = windows.find((window) => window.used != null && (window.limit ?? 0) >= 604800);
    return {
      fetched_at: r?.fetchedAt ?? null,
      stale: !r || now - Date.parse(r.fetchedAt) > 600_000,
      plan: providerPlan(chatGptPlanName(r?.planType), 'chatgpt_usage', r?.fetchedAt),
      short_used_percent: short?.used ?? null,
      short_resets_at: short?.reset ?? null,
      short_limit_seconds: short?.limit ?? null,
      weekly_used_percent: weekly?.used ?? null,
      weekly_resets_at: weekly?.reset ?? null,
      weekly_limit_seconds: weekly?.limit ?? null,
    };
  }

  /**
   * Accounts a new lease could choose, with no reservation, refresh or credential
   * read: the candidate filter of `acquire` (enabled, with a verified payload).
   * Quota only ranks those candidates, it never empties the set.
   */
  async countLeasable(engine: Engine): Promise<number> {
    const owner = ownerRuntimeFor(this.db);
    owner.assertOwner(); const s=owner.state.snapshot(); return s.accounts.by('engine',engine).filter(a=>ownedAccountUsable(s,a)).length;
  }

  async acquire(
    hostId: number,
    engine: Engine,
    scopeId: string,
    sessionId: string,
    threshold: number,
    preferred?: number,
    ownershipMode: 'timed' | 'connection' = 'connection',
    options: AcquireOptions = {},
  ) {
    const owner = ownerRuntimeFor(this.db);
    await drainOwnedProviders(owner);
    const lease = await acquireOwnedProvider(owner,hostId,engine,scopeId,sessionId,threshold,preferred,ownershipMode,options);
    if (lease.proof_fallback) warnProofFallback(engine);
    return lease;
  }

  async session(hostId: number, engine: Engine, id: string) {
    const owner = ownerRuntimeFor(this.db); return ownedProviderSession(owner,hostId,engine,id);
  }

  /**
   * Renews a lease. `model` (Claude, already validated by `leaseModelInput`;
   * null or absent: unchanged) updates the model the lease runs when it
   * differs, in its own owner step; an unchanged model writes nothing, so a
   * heartbeat stays cheap. `model_changed` tells the caller to look at the
   * scope's Mythos requirement.
   */
  async heartbeat(hostId: number, engine: Engine, id: string, model?: string | null): Promise<{ account_id: number; expires_at: string; model_changed?: boolean }> {
    const session = await this.session(hostId, engine, id);
    const account = await this.get(session.accountId, engine);
    if (account.state === 'removed') throw new ConflictError('Account removed');
    const owner = ownerRuntimeFor(this.db);
    const modelChanged = !!model && model !== (session.model ?? null) && (await this.recordLeaseModel(hostId, engine, id, model));
    const changed = modelChanged ? { model_changed: true } : {};
    if(session.ownershipMode==='connection'){noteProviderRenewal(owner,id);return {account_id:session.accountId,expires_at:session.expiresAt,...changed};}
    const expiresAt = new Date(Date.now() + PROVIDER_LEASE_TTL_MS).toISOString();
    await mutateOwnerState(owner,{kind:'provider.session.renew',payload:{hostId,engine,id},prepare({snapshot,draft,write}){
      const current=snapshot.table('providerAccountSessions').get(id);
      if(!current||current.hostId!==hostId||current.engine!==engine||Date.parse(current.expiresAt)<=Date.now())throw new NotFoundError('Account session not found');
      draft.upsert('providerAccountSessions',{...current,expiresAt});write(tx=>tx.update(providerAccountSessions).set({expiresAt}).where(eq(providerAccountSessions.id,id)));return null;
    }});return {account_id:session.accountId,expires_at:expiresAt,...changed};
  }

  /** Stores the model a live lease now runs (`provider_account_sessions.model`); false when it was already stored. */
  private async recordLeaseModel(hostId: number, engine: Engine, id: string, model: string): Promise<boolean> {
    const owner = ownerRuntimeFor(this.db);
    return (await mutateOwnerState(owner, { kind: 'provider.session.model', payload: { hostId, engine, id, model }, prepare({ snapshot, draft, write }) {
      const current = snapshot.table('providerAccountSessions').get(id);
      if (!current || current.hostId !== hostId || current.engine !== engine || leaseExpired(current)) throw new NotFoundError('Account session not found');
      if ((current.model ?? null) === model) return false as never;
      draft.upsert('providerAccountSessions', { ...current, model });
      write((tx) => tx.update(providerAccountSessions).set({ model }).where(eq(providerAccountSessions.id, id)));
      return true as never;
    } })) as unknown as boolean;
  }

  async release(hostId: number, engine: Engine, id: string) {
    const owner=ownerRuntimeFor(this.db);await releaseOwnedProvider(owner,hostId,engine,id);await drainOwnedProviders(owner);return;
  }

  /**
   * Renames an account, changes its state, its quota reserve or (Claude) its
   * CVP flag. A state change is audited as `provider_account.state_changed`
   * {engine, account_id, from, to, actor}, a reserve change as
   * `provider_account.reserve_changed` and a CVP flag change as
   * `provider_account.cvp_changed`, both with the same fields, each in the
   * same write as the change (a no-op or label-only change writes none);
   * `account.updated` keeps recording every request. Returns what changed so
   * the caller can let the policy move scopes off a paused account, off a
   * raised reserve, or where the Mythos target rule now allows.
   *
   * The CVP flag follows Anthropic's model list when the account's current
   * head has a decisive reading (`claude-model-access.ts`): an operator's
   * contrary value is then 409 `cvp_detected`; `source: 'model_list'` is the
   * detection itself setting the flag.
   */
  async update(
    id: number,
    changes: { label?: string; state?: 'enabled' | 'paused' | 'removing'; reserve_percent?: number; cvp_verified?: boolean },
    actor: string | null = null,
    opts: { source?: 'operator' | 'model_list' } = {},
  ): Promise<{ engine: Engine; from: string; to: string; state_changed: boolean; reserve_changed: boolean; reserve_percent: number; cvp_changed: boolean; cvp_verified: boolean }> {
    const source = opts.source ?? 'operator';
    const { reserve_percent: reserveInput, cvp_verified: cvpInput, ...rest } = changes;
    const reserve = reserveInput === undefined ? undefined : reservePercentOf(reserveInput);
    const cvp = cvpInput === undefined ? undefined : cvpInput ? 1 : 0;
    // The columns are `reservePercent` and `cvpVerified`; the audit keeps the API's field names.
    const columns = { ...rest, ...(reserve === undefined ? {} : { reservePercent: reserve }), ...(cvp === undefined ? {} : { cvpVerified: cvp }) };
    const audited = { ...rest, ...(reserve === undefined ? {} : { reserve_percent: reserve }), ...(cvp === undefined ? {} : { cvp_verified: cvp === 1 }) };
    const stateAudit = (account: { id: number; engine: string; state: string }, now: string) =>
      changes.state !== undefined && changes.state !== account.state
        ? { action: 'provider_account.state_changed', details: JSON.stringify({ engine: account.engine, account_id: account.id, from: account.state, to: changes.state, actor }), createdAt: now }
        : null;
    const reserveAudit = (account: { id: number; engine: string; reservePercent?: number | null }, now: string) =>
      reserve !== undefined && reserve !== reservePercentOf(account.reservePercent)
        ? { action: 'provider_account.reserve_changed', details: JSON.stringify({ engine: account.engine, account_id: account.id, from: reservePercentOf(account.reservePercent), to: reserve, actor }), createdAt: now }
        : null;
    const cvpAudit = (account: { id: number; engine: string; cvpVerified?: number | null }, now: string) =>
      cvp !== undefined && cvp !== (account.cvpVerified ? 1 : 0)
        ? { action: 'provider_account.cvp_changed', details: JSON.stringify({ engine: account.engine, account_id: account.id, from: !!account.cvpVerified, to: cvp === 1, actor, source }), createdAt: now }
        : null;
    type Outcome = { engine: Engine; from: string; to: string; state_changed: boolean; reserve_changed: boolean; reserve_percent: number; cvp_changed: boolean; cvp_verified: boolean };
    const owner=ownerRuntimeFor(this.db);
    const outcome = (await mutateOwnerState(owner,{kind:'provider.account.update',payload:{id,...audited,actor},prepare({snapshot,draft,write}){
      const account=ownedAccount(snapshot,id);if(!account)throw new NotFoundError('Provider account not found');
      if(account.state==='removed'||account.state==='removing')throw new ConflictError('Account is being removed');
      // Only Claude has a verification program that gates models (Mythos).
      if(cvp!==undefined&&account.engine!==ENGINE_CLAUDE)throw new ValidationError('cvp_verified applies to Claude accounts only',{param:'cvp_verified'});
      // Anthropic's model list decides while the current head has a decisive reading; the switch is the fallback without one.
      const detected=cvp!==undefined&&source!=='model_list'?decisiveModelAccess(account,claudeModelAccessStateOf(snapshot,id)):null;
      if(detected&&detected.served!==(cvp===1))throw new ConflictError(`Anthropic's model list ${detected.served?'serves':'does not serve'} Mythos to this account (checked ${detected.checked_at}); the CVP flag follows it`,'cvp_detected',{served:detected.served,checked_at:detected.checked_at});
      const now=nowIso();draft.upsert('providerAccounts',{...account,...columns,updatedAt:now});
      const changed=stateAudit(account,now);const reserved=reserveAudit(account,now);const flagged=cvpAudit(account,now);
      write(async tx=>{await tx.update(providerAccounts).set({...columns,updatedAt:now}).where(eq(providerAccounts.id,account.id));await persistAuditLog(tx, {action:'account.updated',details:JSON.stringify({account_id:account.id,...audited,actor}),createdAt:now});if(changed)await persistAuditLog(tx,changed);if(reserved)await persistAuditLog(tx,reserved);if(flagged)await persistAuditLog(tx,flagged);});
      return {engine:account.engine,from:account.state,to:changes.state??account.state,state_changed:!!changed,reserve_changed:!!reserved,reserve_percent:reserve??reservePercentOf(account.reservePercent),cvp_changed:!!flagged,cvp_verified:cvp===undefined?!!account.cvpVerified:cvp===1} as never;
    }})) as unknown as Outcome;
    await this.drainRemoved();wsPublisher.publish('accounts.updated',{account_id:id,...(outcome.state_changed?{state:outcome.to}:{}),...(outcome.reserve_changed?{reserve_percent:outcome.reserve_percent}:{}),...(outcome.cvp_changed?{cvp_verified:outcome.cvp_verified}:{})});
    // The CVP flag, or an account's state, may open or close the Mythos gate (model-entitlements.ts): hosts resync their signed config (launch catalog, model override) and the console refetches its model pickers.
    if(outcome.engine===ENGINE_CLAUDE&&(outcome.cvp_changed||outcome.state_changed))wsPublisher.publish('settings.changed',{key:'model_entitlements'});
    return outcome;
  }

  async drainRemoved() {
    const owner=ownerRuntimeFor(this.db);return drainOwnedProviders(owner);
  }
}
