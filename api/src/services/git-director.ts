import { persistAuditLog } from './audit-log.js';
import { resumedNativeAttachment } from '../control-plane/state/native-resume.js';
import { GIT_RECOVERY_GUIDANCE } from './agent-coordination/recovery-guidance.js';
import { normalizeRemote } from './git-director/remote-normalization.js';
import { currentNativePrincipal, withNativePrincipal } from '../control-plane/state/native-principal.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { getTableColumns } from 'drizzle-orm';
import type { AnyMySqlTable } from 'drizzle-orm/mysql-core';
import { mutateOwnerState, ownerRuntimeFor, type OwnerMutationContext } from '../control-plane/state/runtime.js';
import type { OwnerStateSnapshot } from '../control-plane/state/store.js';
import { stageUpdate } from '../control-plane/state/rows.js';
import { claimContinuouslyHeld, nativeClaimAttachment } from '../control-plane/state/resource-claims.js';
import type { Resource } from './agent-coordination/model.js';
import { bindingReleasable, holderAttached, offlineReleasable } from '../control-plane/state/owner-liveness.js';
import { activeHostEngines } from './host-engine-policy.js';
import { ownedMessagingHost, ownedEngineState, ownedNativeSession, sessionKeepsBinding } from '../control-plane/state/messaging.js';
import type { Json } from '../control-plane/commands.js';
import { adminAudit } from '../control-plane/state/admin.js';
import { versions } from '../db/schema.js';
import type { ManagedHost as Host } from '../control-plane/state/host-registration.js';
import { remoteGitOwner, remoteAddress, type GitProvenance } from './git-director/remote.js';
import { GitDirectorNotifications, type DirectorEvent } from './git-director/notifications.js';
import { readWorkspace } from './agent-messaging/workspace.js';
import { claimsTouchingMerge, lockClaimGate, guardGitMutation } from './agent-coordination/git-guard.js';
/**
 * Git Director: a registry of who is working in which clone, plus an advisory
 * arbiter over merges into shared branches.
 *
 * The orchestrator has no filesystem access to any host. It cannot merge, cannot
 * read an index, and cannot verify that an agent did what it said. Every git
 * fact here is REPORTED by the agent that owns the worktree, and the verdict is
 * advice that agent is free to ignore. That is deliberate: enforcement would
 * mean writing hooks into the operator's `.git`, and an agent willing to
 * fabricate its own diff was already willing to ignore the answer. What the
 * Director actually buys is that four agents in four worktrees can see each
 * other, and that "wait" arrives with the reason attached.
 *
 * The arbitration unit is the CLONE ON A HOST, keyed by
 * `git rev-parse --git-common-dir`, because that is the contention that exists:
 * linked worktrees of one checkout racing for one branch. Clones are grouped
 * across hosts by normalized remote for visibility only — a local merge on one
 * machine must never block a different machine.
 *
 * Caller identity is the worktree PATH, not the credential. `POST /mcp`
 * authenticates a host, and every agent on that box shares one API key, so the
 * credential cannot distinguish two worktrees. Where Agent Messaging is on we
 * join `agent_bus_addresses` on (host_id, cwd_hash) to enrich a registration
 * with its address and engine — enrichment only; the feature works with Agent
 * Messaging off.
 */
import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import { and, eq, sql } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import {
  adminEvents,
  gitClones,
  gitMergeRequests,
  gitWorktrees,
  type GitClone,
  type GitMergeRequest,
  type GitWorktree,
} from '../db/schema.js';
import { ConflictError, NotFoundError, ValidationError } from '../http/errors.js';
import { nowIso, isoOffsetSeconds, parseIso } from '../util/timestamp.js';
import { isEngine } from '../util/engine.js';
import { SettingsService, isTruthyFlagValue } from './settings.js';
import { wsPublisher } from '../ws/publisher.js';
import { sha256Hex } from '../security/hash.js';

/** The `versions` row that switches the whole module on. Absent means off. */
export const GIT_DIRECTOR_ENABLED_FLAG = 'git_director_enabled';

function nativeRegistrationRequired(message: string, workspaceMismatch = false, mismatchFields: string[] = [],
  linkedGap?: { code: string; detail: string }) {
  const recovery = workspaceMismatch
    ? (linkedGap ? ` Same-clone linked worktree exception not met: ${linkedGap.detail}.` : '') +
      ' For a same-clone linked worktree of the checkout your session is bound to, pass the actual clone_dir and task branch and hold two live claims: {kind:"path", path:<exact worktree path>} and {kind:"git", common_dir:<clone_dir>, branch:<task branch>}. The optional path of a git resource is not a path claim. Otherwise bind the actual checkout with agent_context_update; a native child asks its parent to do that before delegating. Rebinding keeps the other registrations and claims of this session, so a task spanning several repositories binds and registers each in turn. A separate repository nested inside your bound checkout (e.g. a submodule) registers directly when you pass its own clone_dir (`git rev-parse --path-format=absolute --git-common-dir` run inside it).'
    : ' Run cxx communicator status; use the original managed native process and its private MCP broker, then retry. A Claude Desktop Code-tab / Agent SDK session connected only to the content MCP has no native agent binding: agent_self, agent_session_name and quota_get are intentionally unavailable there. Start the task through cxx native claude (or clx) in a terminal for supported session-bound coordination. Content MCP access, agent_self or naming alone does not establish connection proof.';
  return new ConflictError(message + recovery, 'git_director_owner_required',
    mismatchFields.length ? { mismatch_fields: mismatchFields, ...(linkedGap ? { linked_worktree_unmet: linkedGap.code } : {}) } : undefined);
}

/**
 * A connection-owned registration that is not `active` (an API restart marks it
 * `uncertain`/`owner_restart`, a dropped native connection `disconnected`) can
 * still pass the exact-owner proof. Name that state instead of letting the
 * merge fall through to a claim refusal or a "worktree changed" race error.
 */
function registrationNotActive(worktree: GitWorktree): ConflictError {
  const state = worktree.status + (worktree.uncertaintyReason ? ` (${worktree.uncertaintyReason})` : '');
  const cause = worktree.uncertaintyReason === 'owner_restart'
    ? ' because the orchestrator restarted'
    : worktree.uncertaintyReason === 'disconnected' ? ' because its native connection dropped' : '';
  return new ConflictError(
    `This worktree registration is ${state}${cause}, so it cannot request a merge lease. ` +
      'From this same session re-run git_register for this worktree_path (same clone_dir, current branch and head_sha) ' +
      'or git_join it to restore the registration, renew any uncertain resource claims with ' +
      'resource_claim_status({claim_id,renew:true}), then retry the same client_request_id.',
    'git_director_owner_uncertain',
    { status: worktree.status, uncertainty_reason: worktree.uncertaintyReason ?? null },
  );
}

/** Optional `versions` row naming the model used for contended verdicts. */
export const GIT_DIRECTOR_MODEL_KEY = 'git_director_model';

export const GIT_DIRECTOR_DEFAULT_MODEL = 'claude-sonnet-5';

/**
 * How long a registration survives without a heartbeat, and how long a granted
 * lease survives without a renew. Both are load-bearing: agents die mid-session
 * constantly, and without a TTL the first crashed one wedges its clone forever
 * and the feature gets switched off. Expiry is swept on read rather than by
 * cron, matching the call-PIN sweep in agent-messaging.ts.
 */
export const REGISTRATION_TTL_SECONDS = 3600;
export const LEASE_TTL_SECONDS = 900;

/**
 * How long a clone may sit with nobody registered in it, no open merge request
 * and no activity at all before the sweep archives it (`archived_at`). Every
 * scratch checkout an agent ever registered (`/tmp/worktrees/…`) used to stay
 * in the registry forever. Archiving is soft and reversible: nothing is
 * deleted, `git_list` hides the clone unless `include_archived` is set, and a
 * returning `git_register` (or a retired registration coming back) revives the
 * same row with its history. Fourteen days matches the default audit and
 * receipt retention, is far beyond any registration lifetime, and is long
 * enough that a checkout left over a holiday is still listed when its owner
 * comes back. Override with `GIT_DIRECTOR_CLONE_ARCHIVE_DAYS`.
 */
export const CLONE_ARCHIVE_DEFAULT_DAYS = 14;

/** Cap on reported path lists, so one enormous diff cannot bloat a row or a prompt. */
const MAX_PATHS = 500;
const MAX_TASK_LENGTH = 2000;
const MAX_PATH_LENGTH = 1024;

export type GitDirectorDb = Pick<Database, 'insert' | 'update' | 'select' | 'delete'>;

interface RegistrationAddress {
  /** Null for a session that started while Agent Messaging was off. */
  id: string | null;
  username: string;
  sessionId: string;
  generation: number;
  linkedRoot?: string;
}

export type Verdict = 'allow' | 'wait' | 'deny';
export type DecidedBy = 'policy' | 'llm' | 'operator';

/**
 * How to merge, answered with every live grant (`next_step`). The served guidance no longer
 * repeats it (`guidance/rules.ts`, GD-MERGE, GD-ADVANCED and GD-VERIFY name this constant's text).
 */
export const MERGE_GRANT_STEPS =
  'Isolated work: merge under the lease only while the original checkout is on the target branch and its index and worktree are clean, preferring fast-forward. ' +
  'If the target advanced, release, merge it into your branch, resolve conflicts there, recheck and request again. ' +
  'Verify with `git merge-base --is-ancestor <task-sha> <target-sha>`; on retries check that first, since an already integrated result needs no second commit or merge. ' +
  'Then git_release.';

export interface MergeBriefContender {
  worktree_path: string;
  branch: string | null;
  username: string;
  task: string | null;
  /** How long this contender has held the lease, in seconds. Null when queued. */
  held_for_seconds: number | null;
}

export interface MergeBrief {
  target_branch: string;
  requester: MergeBriefContender;
  holder: MergeBriefContender | null;
  /** Paths the requester and the holder both touch. Computed, never agent prose. */
  overlap: string[];
  requester_path_count: number | null;
  queue_depth: number;
}

export interface JudgeVerdict {
  verdict: Verdict;
  reason: string;
  wait_seconds?: number;
}

/**
 * The contended-path arbiter. Returning `null` — from an unconfigured runner, a
 * timeout, or output that is not one of the three verdicts — sends the caller
 * down the deterministic fallback. That is the whole contract: a judge may
 * decline, it may never block.
 */
export interface GitDirectorJudge {
  readonly model: string;
  judge(brief: MergeBrief): Promise<JudgeVerdict | null>;
}

export interface GitDirectorServiceDeps {
  db: Database;
  settings: SettingsService;
  judge?: GitDirectorJudge | null;
  now?: () => string;
  /**
   * Liveness window for the addresses this Director consumes, in seconds.
   * Callers that can reach env should pass `AGENT_PORTAL_HEARTBEAT_FRESH_SECONDS`
   * so the Director and Agent Messaging cannot disagree about who is alive;
   * without it both fall back to the same shared default.
   */
  freshSeconds?: number;
  /** Idle window before a clone is archived; callers pass `GIT_DIRECTOR_CLONE_ARCHIVE_DAYS`. */
  cloneArchiveDays?: number;
  notifications?: GitDirectorNotifications;
}


/**
 * Why a reported target HEAD cannot be a commit, or null when it may be one.
 *
 * The Director never reads a worktree, so it cannot prove a SHA exists; it can
 * still refuse the shape an agent produces by padding a short hash with zeros
 * to satisfy the length check. Eight leading or trailing zeros occur in a real
 * SHA about once in two billion commits, and the all-zero null SHA is caught by
 * the same rule.
 */
export function reportedShaProblem(sha: string): string | null {
  if (!/^[a-f0-9]{40,64}$/.test(sha)) return 'target_head_sha must be a full 40-64 lowercase hex commit SHA; use git rev-parse HEAD';
  if (/^0{8}|0{8}$/.test(sha)) return 'target_head_sha starts or ends with eight or more zeros, which looks like a padded short hash; report the full output of git rev-parse on the target branch';
  return null;
}

/** Absolute-path normalization: collapse duplicate and trailing separators. */
export function normalizePath(raw: string): string {
  const value = String(raw ?? '').trim();
  if (!value) return '';
  const collapsed = value.replace(/\/{2,}/g, '/');
  return collapsed.length > 1 ? collapsed.replace(/\/+$/, '') : collapsed;
}

/**
 * Paths both sides touch. A directory prefix counts: one agent rewriting
 * `api/src/services/` and another editing a file inside it are in each other's
 * way even though no exact path repeats.
 */
export function overlappingPaths(left: readonly string[], right: readonly string[]): string[] {
  const hits = new Set<string>();
  for (const a of left) {
    for (const b of right) {
      if (a === '.' || b === '.' || a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)) hits.add(a);
    }
  }
  return [...hits].sort();
}

/** A non-holding peer whose `git_join` declarations cover some changed paths. */
export interface PeerOverlap {
  worktree_id: string;
  worktree_path: string;
  username: string;
  branch: string | null;
  /** Requester's changed paths that fall on or under this peer's declarations. */
  paths: string[];
}

/**
 * Changed paths that land on what live peers declared via `git_join`, per peer.
 * Uses the same segment-aware prefix rule as {@link overlappingPaths}, so a
 * declared `docs` covers `docs/x.md` and a declared `doc` does not.
 */
export function peerDeclarationOverlap(
  changedPaths: readonly string[],
  peers: ReadonlyArray<{
    worktree_id: string;
    worktree_path: string;
    username: string;
    branch: string | null;
    declared_paths: readonly string[];
  }>,
): PeerOverlap[] {
  const out: PeerOverlap[] = [];
  for (const peer of peers) {
    const paths = overlappingPaths(changedPaths, peer.declared_paths);
    if (paths.length === 0) continue;
    out.push({
      worktree_id: peer.worktree_id,
      worktree_path: peer.worktree_path,
      username: peer.username,
      branch: peer.branch,
      paths,
    });
  }
  return out;
}

/**
 * Overlap with an `uncertain` registration whose owner is not attached (and has
 * no attached same-transcript successor): typically every registration right
 * after an API restart, or a peer whose connection dropped and has not come
 * back. Advisory only — it may be released at the end of the reconnect grace.
 */
export interface StalePeerOverlap extends PeerOverlap {
  status: string;
  uncertainty_reason: string | null;
}

/**
 * Overlap with another registration of the requesting worktree's own agent
 * session (a main checkout and its linked task worktree, say). Never a peer:
 * reported apart so nobody coordinates with itself.
 */
export interface OwnOverlap extends PeerOverlap {
  owned_by_you: true;
}

interface PeerDeclaration {
  worktree_id: string;
  worktree_path: string;
  username: string;
  branch: string | null;
  declared_paths: string[];
  status: string;
  uncertainty_reason: string | null;
  /** Uncertain and nobody attached to continue it: reported, never counted. */
  possibly_stale: boolean;
  /** Registered by the requesting worktree's own agent session. */
  own: boolean;
}

/**
 * {@link peerDeclarationOverlap} split by owner and liveness: `ownOverlap`
 * names the requester's own other registrations, `peerOverlap` counts
 * (active peers, and uncertain ones whose owner is attached), while
 * `stalePeerOverlap` names possibly stale declarations so they stay visible
 * without blocking or isolating anybody.
 */
function splitPeerDeclarationOverlap(
  changedPaths: readonly string[],
  declarations: readonly PeerDeclaration[],
): { peerOverlap: PeerOverlap[]; stalePeerOverlap: StalePeerOverlap[]; ownOverlap: OwnOverlap[] } {
  const peers = declarations.filter((peer) => !peer.own);
  const stale = peers.filter((peer) => peer.possibly_stale);
  const byId = new Map(stale.map((peer) => [peer.worktree_id, peer]));
  return {
    ownOverlap: peerDeclarationOverlap(changedPaths, declarations.filter((peer) => peer.own))
      .map((hit) => ({ ...hit, owned_by_you: true as const })),
    peerOverlap: peerDeclarationOverlap(changedPaths, peers.filter((peer) => !peer.possibly_stale)),
    stalePeerOverlap: peerDeclarationOverlap(changedPaths, stale).map((hit) => ({
      ...hit,
      status: byId.get(hit.worktree_id)!.status,
      uncertainty_reason: byId.get(hit.worktree_id)!.uncertainty_reason,
    })),
  };
}

interface PathScope {
  paths: string[];
  count: number | null;
  digest?: string;
}

/** Scope entries name real Git paths, including spaces and literal '*' characters. */
function pathScope(raw: unknown, worktree: string): PathScope {
  const entries = raw == null ? [] : Array.isArray(raw) ? raw : [raw];
  const unique = new Set<string>();
  for (const entry of entries) {
    if (typeof entry !== 'string' || !entry.length || entry.length > MAX_PATH_LENGTH || entry.includes('\0') || entry.split('/').includes('..'))
      throw new ValidationError('Each Git path must be a nonempty checkout path of at most 1024 characters, without NUL or parent traversal');
    const path = posix.relative(worktree, posix.resolve(worktree, entry)) || '.';
    if (path === '..' || path.startsWith('../')) throw new ValidationError('Git path is outside the registered worktree');
    unique.add(path);
  }
  const paths = [...unique];
  if (paths.length < MAX_PATHS) return { paths, count: paths.length };
  return { paths: ['.'], count: paths.length, digest: sha256Hex(JSON.stringify(paths.sort())) };
}

function storedJson(raw: unknown): unknown {
  return typeof raw === 'string' ? JSON.parse(raw) : raw;
}

/** Older releases capped the array and accepted paths outside the current grammar.
 * Their original scope cannot be reconstructed. Keep the stored receipt and
 * require checkout-wide coverage for every subsequent decision on its ID. */
function storedScope(raw: unknown, worktree: string): PathScope {
  const unknownScope: PathScope = { paths: ['.'], count: null };
  try {
    const paths = storedJson(raw);
    if (paths != null && (!Array.isArray(paths) || paths.length >= MAX_PATHS)) return unknownScope;
    return pathScope(paths, worktree);
  } catch (error) {
    if (error instanceof ValidationError || error instanceof SyntaxError) return unknownScope;
    throw error;
  }
}

function declaredPaths(raw: unknown, worktree: string): string[] {
  return storedScope(raw, worktree).paths;
}

function holderPaths(request: GitMergeRequest | null, worktree: GitWorktree | null): string[] {
  if (!request) return [];
  if (!worktree) return ['.'];
  return [...declaredPaths(request.changedPaths, worktree.worktreePath), ...declaredPaths(worktree.declaredPaths, worktree.worktreePath)];
}

interface OverlapReceipt { paths: string[]; reported_count: number; reported_sha256: string }

function overlapReceipt(request: GitMergeRequest): OverlapReceipt | null {
  const raw = storedJson(request.overlap);
  if (raw == null || Array.isArray(raw)) return null;
  const receipt = raw as Partial<OverlapReceipt>;
  if (!Array.isArray(receipt.paths) || !Number.isSafeInteger(receipt.reported_count) || Number(receipt.reported_count) < MAX_PATHS ||
      typeof receipt.reported_sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(receipt.reported_sha256))
    throw new ValidationError('Invalid stored Git overlap receipt');
  return receipt as OverlapReceipt;
}

function mergeScope(request: GitMergeRequest, worktree: string): PathScope {
  const scope = storedScope(request.changedPaths, worktree);
  const receipt = overlapReceipt(request);
  return receipt ? { paths: scope.paths, count: receipt.reported_count, digest: receipt.reported_sha256 } : scope;
}

function assertSameMerge(request: GitMergeRequest, worktree: string, input: {
  targetBranch: string; baseSha: string | null; headSha: string | null; scope: PathScope;
}) {
  const stored = mergeScope(request, worktree);
  if (stored.count === null || stored.count !== input.scope.count || stored.digest !== input.scope.digest ||
      request.targetBranch !== input.targetBranch || request.baseSha !== input.baseSha || request.headSha !== input.headSha ||
      JSON.stringify([...stored.paths].sort()) !== JSON.stringify([...input.scope.paths].sort()))
    throw new ConflictError('Merge request ID already exists with different or unverifiable inputs. Use git_merge_status for the original request.', 'git_director_request_conflict');
}

/**
 * Registration binding state, mirrored from `git_list`'s `agent_address_bound`
 * so an unbound registration is visible at registration time instead of first
 * surfacing as an unattributable claim at the merge guard.
 */
function bindingWire(address: { id: string | null } | null): Record<string, unknown> {
  if (address) return { agent_address_bound: address.id !== null };
  return {
    agent_address_bound: false,
    binding_hint:
      'No unique live agent session on this host matched engine, username and this worktree directory, so ' +
      'resource claims cannot be attributed to this registration. Pass username and engine, and run ' +
      'agent_context_update with this worktree as cwd/git_root first if your session started elsewhere.',
  };
}

function readOverlap(raw: unknown): string[] {
  const parsed = storedJson(raw);
  const paths = Array.isArray(parsed) ? parsed : (parsed as Partial<OverlapReceipt> | null)?.paths;
  return Array.isArray(paths) ? paths.slice(0, MAX_PATHS) : [];
}

function requiredString(args: Record<string, unknown>, key: string, max = 1024): string {
  const value = String(args[key] ?? '').trim();
  if (!value) throw new ValidationError(`${key} is required`, { param: key });
  if (value.length > max) throw new ValidationError(`${key} is too long`, { param: key });
  return value;
}

function optionalString(args: Record<string, unknown>, key: string, max = 1024): string | null {
  const value = String(args[key] ?? '').trim();
  if (!value) return null;
  return value.length > max ? value.slice(0, max) : value;
}

/** Default and ceiling page sizes for `git_list`; see {@link summarizeCloneEntry}. */
const LIST_SUMMARY_DEFAULT_LIMIT = 20;
const LIST_MAX_LIMIT = 100;
/** A clone whose last registration retired this recently is not yet idle. */
const IDLE_RECENT_RELEASE_MS = 86_400_000;
const LIST_SUMMARY_WORKTREE_CAP = 25;
const LIST_SUMMARY_TASK_CHARS = 120;

function listInt(raw: unknown, min: number, max: number, fallback: number): number {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Math.trunc(Number(raw));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/**
 * The compact shape `git_list` returns by default.
 *
 * The full listing carries every worktree's declared paths and task, every
 * lease's reason and overlap, and up to 25 stale registrations per clone, which
 * is what pushed one busy host past 68k characters and past the tool-result
 * window of the clients that call it (the agent then never saw the registry at
 * all). The summary keeps what the pre-work "who is in my checkout" question
 * needs: where each clone is, who is registered in it, on which branch, and
 * whether a lease is live. Counts replace the lists that were dropped, and
 * `detail: "full"` or `scope: "clone"` brings the whole entry back.
 */
export function summarizeCloneEntry(entry: Record<string, unknown>): Record<string, unknown> {
  const worktrees = Array.isArray(entry['worktrees']) ? (entry['worktrees'] as Array<Record<string, unknown>>) : [];
  const leases = Array.isArray(entry['leases']) ? (entry['leases'] as Array<Record<string, unknown>>) : [];
  const stale = Array.isArray(entry['stale']) ? (entry['stale'] as unknown[]) : [];
  const { worktrees: _w, leases: _l, stale: _s, ...clone } = entry;
  void _w;
  void _l;
  void _s;
  const clip = (value: unknown): unknown =>
    typeof value === 'string' && value.length > LIST_SUMMARY_TASK_CHARS
      ? `${value.slice(0, LIST_SUMMARY_TASK_CHARS)}…`
      : value;
  return {
    ...clone,
    worktree_count: worktrees.length,
    worktrees: worktrees.slice(0, LIST_SUMMARY_WORKTREE_CAP).map((w) => ({
      worktree_id: w['worktree_id'],
      worktree_path: w['worktree_path'],
      ...('owned_by_you' in w ? { owned_by_you: w['owned_by_you'] } : {}),
      username: w['username'],
      engine: w['engine'],
      branch: w['branch'],
      head_sha: w['head_sha'],
      task: clip(w['task']),
      target_branch: w['target_branch'],
      heartbeat_at: w['heartbeat_at'],
      status: w['status'], ownership_mode: w['ownership_mode'], uncertainty_reason: w['uncertainty_reason'], presence_source: w['presence_source'], expires_at: w['expires_at'],
    })),
    worktrees_truncated: worktrees.length > LIST_SUMMARY_WORKTREE_CAP,
    lease_count: leases.length,
    leases: leases.map((l) => ({
      request_id: l['request_id'],
      worktree_id: l['worktree_id'],
      target_branch: l['target_branch'],
      verdict: l['verdict'],
      lease_expires_at: l['lease_expires_at'],
    })),
    // Capped at 25 per clone, like the full listing; only the count is kept.
    stale_count: stale.length,
  };
}

function secondsBetween(from: string | null, to: string): number | null {
  const start = parseIso(from);
  const end = parseIso(to);
  if (!start || !end) return null;
  return Math.max(0, Math.round((end.getTime() - start.getTime()) / 1000));
}

/** Recorded with every release the 24 h backstop makes (registration, lease, request, claim). */
const OFFLINE_RELEASE_REASON = 'owner_offline_24h';
const OFFLINE_REQUEST_REASON = 'Released: the owning agent has been offline for more than 24 hours (owner_offline_24h).';
/** The decisions the Director gives; `expired` and `withdrawn` in `verdict` are rows from before migration 0228. */
const DECIDED_VERDICTS = new Set(['allow', 'wait', 'deny']);
function decidedVerdict(row: Pick<GitMergeRequest, 'verdict'>): string | null {
  return DECIDED_VERDICTS.has(row.verdict) ? row.verdict : null;
}
/** The verdict agents polling `git_merge_status` have always read: it turns `expired` / `withdrawn` once the request is over. */
function agentVerdict(row: Pick<GitMergeRequest, 'verdict' | 'outcome' | 'completedAt'>): string {
  if (!row.completedAt || row.verdict === 'deny' || !DECIDED_VERDICTS.has(row.verdict)) return row.verdict;
  return row.outcome === 'expired' ? 'expired' : 'withdrawn';
}
/** How a request ended after the agent's `git_release` report: an abandoned merge failed, an unreported one is withdrawn. */
function outcomeOfReport(reported: string): 'merged' | 'failed' | 'withdrawn' {
  return reported === 'merged' ? 'merged' : reported === 'aborted' ? 'failed' : 'withdrawn';
}

function isExpired(at: string | null | undefined, now: string): boolean {
  if (!at) return false;
  const deadline = parseIso(at);
  const current = parseIso(now);
  if (!deadline || !current) return false;
  return deadline.getTime() <= current.getTime();
}

/**
 * Clones the sweep should archive. A clone qualifies only when it is not
 * archived, nobody holds a registration in it (`active` or `uncertain` — an
 * uncertain one is exclusion kept for an owner that may reconnect), no merge
 * request in it is still open (a lease or a queued wait), and nothing about it
 * has moved for `archiveDays`. "Moved" is the newest of the clone's own
 * `last_seen_at`/`updated_at` and every timestamp its registrations and
 * requests carry: `last_seen_at` alone is only bumped by `git_register`, so a
 * connection-owned session registered three weeks ago and released an hour
 * ago would otherwise vanish while its release is still news. An unparseable
 * `last_seen_at` never archives.
 */
export function archivableClones(
  clones: readonly GitClone[],
  worktrees: ReadonlyArray<Pick<GitWorktree, 'cloneId' | 'status' | 'heartbeatAt' | 'releasedAt' | 'updatedAt'>>,
  requests: ReadonlyArray<Pick<GitMergeRequest, 'cloneId' | 'completedAt' | 'updatedAt'>>,
  now: string,
  archiveDays: number,
): GitClone[] {
  const cutoff = Date.parse(now) - archiveDays * 86_400_000;
  if (!Number.isFinite(cutoff)) return [];
  const blocked = new Set<string>();
  const latest = new Map<string, number>();
  const touch = (cloneId: string, ...stamps: Array<string | null | undefined>) => {
    for (const stamp of stamps) {
      const at = stamp ? Date.parse(stamp) : NaN;
      if (Number.isFinite(at) && at > (latest.get(cloneId) ?? -Infinity)) latest.set(cloneId, at);
    }
  };
  for (const row of worktrees) {
    if (row.status === 'active' || row.status === 'uncertain') blocked.add(row.cloneId);
    touch(row.cloneId, row.heartbeatAt, row.releasedAt, row.updatedAt);
  }
  for (const row of requests) {
    if (!row.completedAt) blocked.add(row.cloneId);
    touch(row.cloneId, row.completedAt, row.updatedAt);
  }
  return clones.filter((clone) => {
    if (clone.archivedAt || blocked.has(clone.id)) return false;
    const seen = Date.parse(clone.lastSeenAt);
    if (!Number.isFinite(seen)) return false;
    touch(clone.id, clone.lastSeenAt, clone.updatedAt);
    return (latest.get(clone.id) ?? seen) < cutoff;
  });
}

export interface GitDirectorModuleState {
  enabled: boolean;
  model: string;
  clones: number;
  worktrees: number;
  updated_at: string | null;
}

const ownedGitTables = { gitClones, gitWorktrees, gitMergeRequests };
type GitTableName=keyof typeof ownedGitTables;
type GitRow<K extends GitTableName>=(typeof ownedGitTables)[K]['$inferSelect'];
interface OwnedGitCommand {
  ctx: OwnerMutationContext;
  checks: Array<(snapshot: OwnerStateSnapshot) => void>;
}
export class GitDirectorService {
  private readonly now: () => string;
  /** What each waiting request was last decided on. Keyed by the immutable row, so an entry goes with its request. */
  private readonly evaluatedWaits = new WeakMap<GitMergeRequest,string>();

  constructor(private readonly deps: GitDirectorServiceDeps) {
    this.now = deps.now ?? nowIso;
  }

  private readonly ownedContext = new AsyncLocalStorage<OwnedGitCommand>();
  private command(): OwnedGitCommand {
    const command = this.ownedContext.getStore();
    if (!command) throw new Error('Git mutation requires an owner command');
    return command;
  }
  private snapshot(db: GitDirectorDb = this.deps.db): OwnerStateSnapshot {
    const owner=ownerRuntimeFor(db);owner.assertOwner();
    return this.ownedContext.getStore()?.ctx.draft.view()??owner.state.snapshot();
  }
  private rows<K extends GitTableName>(db:GitDirectorDb,name:K): GitRow<K>[] {
    const snapshot=this.snapshot(db);return [...snapshot.table(name).all()] as unknown as GitRow<K>[];
  }
  private async updateRows<K extends GitTableName>(name:K,ids:readonly string[],patch:Partial<GitRow<K>>):Promise<void>{
    if(!ids.length)return;
    const context=this.command().ctx;
    for(const id of ids)stageUpdate(context,name,id,patch);
    return;
  }
  private async insertRow<K extends GitTableName>(name:K,values:(typeof ownedGitTables)[K]['$inferInsert']):Promise<void>{
    const context=this.command().ctx;
    const full:Record<string,unknown>={};
    for(const [key,column]of Object.entries(getTableColumns(ownedGitTables[name]))){
      const value=(values as Record<string,unknown>)[key];
      if(value!==undefined)full[key]=value;
      else if(column.default!==undefined&&(column.default===null||typeof column.default!=='object'))full[key]=column.default;
      else if(!column.notNull)full[key]=null;
      else throw new Error(`Missing explicit Git ${name}.${key}`);
    }
    context.draft.upsert(name,full as GitRow<K>);
    context.write(async tx=>tx.insert(ownedGitTables[name] as AnyMySqlTable).values(values));return;
  }

  private registrationProof(row: GitWorktree, snapshot = this.snapshot()): boolean {
    const owner = ownerRuntimeFor(this.deps.db);
    if (!row.agentSessionId) return false;
    const session = snapshot.sessions.get(row.agentSessionId);
    if (!session || session.endedAt || session.bindingGeneration !== row.agentBindingGeneration || session.agentBusAddressId !== row.agentBusAddressId) return false;
    try { const host=ownedMessagingHost(snapshot, session.hostId); if (host.authFingerprint !== session.hostAuthFingerprint || !isEngine(session.engine) || !activeHostEngines(host.engines,ownedEngineState(snapshot)).includes(session.engine)) return false; } catch { return false; }
    return Boolean(row.nativeInstanceId && nativeClaimAttachment(owner, session, row.nativeInstanceId));
  }
  private requireRegistrationProof(row: GitWorktree, requireCaller = false): void {
    const principal = currentNativePrincipal();
    const check = (snapshot = this.snapshot()) => {
      if (!this.registrationProof(row,snapshot)) throw new ConflictError('The original native instance must reattach; this registration retains exclusion.' + GIT_RECOVERY_GUIDANCE, 'git_director_owner_uncertain');
      if (principal || requireCaller) {
        if (!principal) throw nativeRegistrationRequired('Authenticated original session required for registration changes');
        const {session} = ownedNativeSession(snapshot,principal.sessionId,principal.bridgeToken);
        if (session.id !== row.agentSessionId || session.bindingGeneration !== row.agentBindingGeneration)
          throw new ConflictError('Registration belongs to another session binding.' + GIT_RECOVERY_GUIDANCE,'git_director_owner_uncertain');
      }
    };
    check();
    this.ownedContext.getStore()?.checks.push(check);
  }
  private readonly broadcasts = new WeakMap<object, Array<{ type: string; payload: Record<string, unknown> }>>();

  private async transaction<T>(action: (tx: GitDirectorDb) => Promise<T>): Promise<T> {
    const owner=ownerRuntimeFor(this.deps.db);
    if(this.ownedContext.getStore())throw new Error('Nested Git owner transaction');
    const principal=currentNativePrincipal();
    let result!:T;const events:Array<{type:string;payload:Record<string,unknown>}>=[],checks:Array<(snapshot:OwnerStateSnapshot)=>void>=[];
    await mutateOwnerState(owner,{kind:'git.command',payload:{},authorize:snapshot=>{for(const check of checks)check(snapshot);},prepare:async ctx=>{
      this.broadcasts.set(this.deps.db,events);
      try{result=await this.ownedContext.run({ctx,checks},()=>principal?withNativePrincipal(principal,()=>action(this.deps.db)):action(this.deps.db));}
      finally{this.broadcasts.delete(this.deps.db);}
      // Keep the same finite recent-decision projection as bootstrap; history
      // remains durable and is read explicitly by request ID when requested.
      for (const clone of ctx.draft.table('gitClones').all()) {
        const rows=[...ctx.draft.table('gitMergeRequests').by('cloneId',clone.id)].sort((a,b)=>b.requestedAt.localeCompare(a.requestedAt)||b.id.localeCompare(a.id));
        for(const row of rows.slice(25))if(row.completedAt)ctx.draft.remove('gitMergeRequests',row.id);
      }
      return ()=>JSON.parse(JSON.stringify(result??null)) as Json;
    }});
    for(const event of events)wsPublisher.publish(event.type,event.payload);
    return result;
  }

  private publish(tx: GitDirectorDb, kind: string, cloneId?: string) {
    this.broadcasts.get(tx)?.push({ type: 'git_director.changed', payload: { kind, ...(cloneId ? { clone_id: cloneId } : {}) } });
  }

  private async notify(tx: GitDirectorDb, event: DirectorEvent) {
    const context=this.command().ctx;
    const ids=this.deps.notifications?.enqueueOwned(context,ownerRuntimeFor(this.deps.db),event,this.now())??[];
    for(const id of ids)this.broadcasts.get(tx)?.push({type:'agent_messaging.message.changed',payload:{message_id:id,status:'queued'}});
    return;
  }

  private async notificationRevision(db: GitDirectorDb = this.deps.db): Promise<number> {
    const snapshot=this.snapshot(db);return Number(snapshot.setting('owner_admin_event_id')??0);
  }

  // ── module switch ─────────────────────────────────────────────────────────

  async getEnabled(): Promise<boolean> {
    return await this.deps.settings.getFlag(GIT_DIRECTOR_ENABLED_FLAG, false);
  }

  async getModel(): Promise<string> {
    const raw = await this.deps.settings.getString(GIT_DIRECTOR_MODEL_KEY, null);
    return raw?.trim() || this.deps.judge?.model || GIT_DIRECTOR_DEFAULT_MODEL;
  }

  async adminState(): Promise<GitDirectorModuleState> {
    const meta = await this.deps.settings.getWithMeta(GIT_DIRECTOR_ENABLED_FLAG);
    const cloneRows = this.rows(this.deps.db,'gitClones').filter(row=>!row.archivedAt);
    const worktreeRows = this.rows(this.deps.db,'gitWorktrees');
    return {
      enabled: await this.getEnabled(),
      model: await this.getModel(),
      clones: cloneRows.length,
      worktrees: worktreeRows.filter((row) => row.status === 'active').length,
      updated_at: meta.updatedAt,
    };
  }

  async setEnabled(enabled: boolean): Promise<GitDirectorModuleState> {
    await this.transaction(async tx => {
      await lockClaimGate(tx);
      const settings = new SettingsService(tx as Database);
      const previous = await settings.getFlag(GIT_DIRECTOR_ENABLED_FLAG, false);
      const context = this.command().ctx;
      const row = {name:GIT_DIRECTOR_ENABLED_FLAG,version:enabled?'1':'0',updatedAt:this.now()}; context.draft.upsert('versions',row); context.write(async db => db.insert(versions).values(row).onDuplicateKeyUpdate({set:{version:row.version,updatedAt:row.updatedAt}}));
      if (previous !== enabled) await this.notify(tx, { kind: 'module_toggled', audience: 'active', includeActor: true, detail: { enabled, registrations_retained: true, leases_revoked: false, recheck_required: enabled } });
      this.broadcasts.get(tx)?.push({ type: 'settings.changed', payload: { kind: 'git_director', enabled } });
      this.publish(tx, 'state');
    });
    return await this.adminState();
  }

  /** How many live clones this host can see. Used by the AGENTS.md renderer. */
  async availableCount(host: Host | null): Promise<number> {
    const rows = this.rows(this.deps.db, 'gitClones');
    return rows.filter((row) => !row.archivedAt && (host === null || row.hostId === host.id)).length;
  }

  // ── expiry sweep ──────────────────────────────────────────────────────────

  /**
   * Reclaim what forgotten clients left behind, and record that it was forgotten
   * rather than finished.
   *
   * An agent that vanishes mid-task is the normal case, not the exception: a
   * closed terminal, a killed wrapper, a rebooted laptop, a session that simply
   * ended. None of those call `git_release`. Left alone, that agent's
   * registration keeps claiming a worktree it no longer occupies, and — far
   * worse — its lease keeps a shared branch shut against everybody else. The
   * first forgotten client that wedges a repository forever is how this feature
   * gets switched off, so reclaiming is a first-class operation rather than
   * cleanup.
   *
   * There are two independent signals, and using only the second is the mistake
   * to avoid:
   *
   *  1. **Definitive death.** When Agent Messaging bound an address to the
   *     registration, `agent_bus_addresses.current_session_id` is NULL exactly
   *     when no wrapper lifecycle is attached — the agent is not running, and no
   *     amount of waiting will bring this one back. That is the same liveness
   *     the fleet already computes for `agent_list`, deliberately reused rather
   *     than reinvented as a second heartbeat, and it reclaims in seconds
   *     instead of waiting out a TTL.
   *  2. **Silence.** With Agent Messaging off there is no address to consult, so
   *     the TTL is the only signal left. It is the fallback, never the primary.
   *
   * Swept on read, at the top of every listing and every decision, like
   * `sweepPinsLocked` in agent-messaging/conference.ts — a timer nobody can observe is
   * worse than work done by whoever next looks.
   *
   * Nothing is deleted here. An expired registration keeps its row so `git_list`
   * and the console can still show that somebody WAS here and when they were last
   * seen; a registration that silently disappeared would read as an empty clone,
   * which is a worse lie than a stale one. Rows unused for 90 days leave through
   * `ops/aged-records-worker.ts`.
   */
  async reconcileOwned(): Promise<void> {
    await this.sweepForRead(this.now());
  }
  /** Digest of everything a waiting decision depends on: its clone's rows and the claims that overlap the merge. */
  private waitInputs(request: GitMergeRequest): string {
    const snapshot=this.snapshot();
    const clone=snapshot.table('gitClones').get(request.cloneId),worktree=snapshot.table('gitWorktrees').get(request.worktreeId);
    const claims=clone&&worktree?claimsTouchingMerge(snapshot.table('agentResourceClaims').all(),clone,worktree,request.targetBranch,storedScope(request.changedPaths,worktree.worktreePath).paths):[];
    return sha256Hex(JSON.stringify([snapshot.table('gitWorktrees').by('cloneId',request.cloneId),snapshot.table('gitMergeRequests').by('cloneId',request.cloneId),claims]));
  }
  private async sweepForRead(now: string): Promise<void> {
    if (await this.sweepExpired(this.deps.db, now, false)) {
      await this.transaction(tx => this.sweepExpired(tx, now));
    }
  }

  private async sweepExpired(db: GitDirectorDb, now: string, apply = true): Promise<boolean> {
    const snapshot = this.snapshot(db);
    const owner = ownerRuntimeFor(this.deps.db);
    // A row that only now loses its proof starts its continuation window now.
    const gone = (row: GitWorktree, since: string | null = row.updatedAt) =>
      bindingReleasable(owner, snapshot, row.agentSessionId, row.agentBindingGeneration, since, Date.parse(now));
    const lostProof = snapshot.table('gitWorktrees').by('status', 'active').filter(row => !this.registrationProof(row, snapshot));
    // An uncertain registration is exclusion kept for an owner that may
    // reconnect. Once that owner is gone (ended, or offline past the
    // reconnect grace, or moved to a newer binding or successor that did not
    // continue it within that grace), nothing can come back for it: abandon
    // it, which frees the path for every other session, and take its open
    // merge requests with it. A row that only now
    // lost its proof to an already-gone owner skips the uncertain step.
    const abandoned = [
      ...snapshot.table('gitWorktrees').by('status', 'uncertain').filter(row =>
        ['disconnected', 'owner_restart'].includes(row.uncertaintyReason ?? '') && gone(row)),
      ...lostProof.filter(row => gone(row, now)),
    ];
    // The server's backstop: an agent offline for 24 h holds nothing, whatever kept its registration
    // (a timed one, an uncertainty reason that waits for an operator, a proof that never went stale).
    const offlineIds = new Set<string>();
    for (const status of ['active', 'uncertain'] as const)
      for (const row of snapshot.table('gitWorktrees').by('status', status)) {
        if (abandoned.some(a => a.id === row.id) || !offlineReleasable(owner, snapshot, row.agentSessionId, Date.parse(now), Date.parse(row.heartbeatAt) || -Infinity)) continue;
        abandoned.push(row);
        offlineIds.add(row.id);
      }
    const abandonedIds = new Set(abandoned.map(row => row.id));
    const uncertain = lostProof.filter(row => !abandonedIds.has(row.id));
    const recovered = snapshot.table('gitWorktrees').by('status', 'uncertain').filter(row =>
      row.ownershipMode === 'connection' && ['disconnected', 'owner_restart'].includes(row.uncertaintyReason ?? '') &&
      this.registrationProof(row, snapshot));
    const orphaned = snapshot.table('gitMergeRequests').all().filter(row => !row.completedAt && abandonedIds.has(row.worktreeId));
    const expired = snapshot.table('gitMergeRequests').by('verdict', 'allow').filter(row => !row.completedAt && !abandonedIds.has(row.worktreeId) && isExpired(row.leaseExpiresAt, now));
    // Every clone and registration row is hydrated (only completed merge
    // history is trimmed, and only the newest of it can matter here).
    // Registrations retired in this same pass still read as `active` here, so
    // their clone archives on a later sweep rather than in the same breath.
    const archive = archivableClones(snapshot.table('gitClones').all(), snapshot.table('gitWorktrees').all(),
      snapshot.table('gitMergeRequests').all(), now, this.cloneArchiveDays);
    if (!apply) return Boolean(uncertain.length || recovered.length || abandoned.length || expired.length || archive.length);
    // Offline-released registrations count as work done: see the return below.
    for (const row of uncertain) {
      await this.updateRows('gitWorktrees', [row.id], { status: 'uncertain', uncertaintyReason: 'disconnected', updatedAt: now });
      this.publish(db, 'worktree', row.cloneId);
    }
    for (const row of recovered) {
      // Recovery uses the recorded session, binding and native instance, never
      // address presence alone. Recheck that exact proof at command commit.
      this.command().checks.push(current => {
        if (!this.registrationProof(row, current)) throw new ConflictError('Native instance disconnected before registration recovery', 'git_director_owner_uncertain');
      });
      await this.updateRows('gitWorktrees', [row.id], { status: 'active', uncertaintyReason: null, updatedAt: now });
      this.publish(db, 'worktree', row.cloneId);
    }
    for (const request of orphaned) {
      const offline = offlineIds.has(request.worktreeId);
      await this.updateRows('gitMergeRequests', [request.id], request.verdict === 'allow'
        ? { outcome: 'expired', completedAt: now, reason: offline ? OFFLINE_REQUEST_REASON : 'Lease reclaimed: the holding agent is no longer registered in this clone.', updatedAt: now }
        : { outcome: 'withdrawn', completedAt: now, reason: offline ? OFFLINE_REQUEST_REASON : 'Withdrawn: the requesting agent went offline and its registration was abandoned.', updatedAt: now });
      if (offline) adminAudit(this.command().ctx, 'git_director.owner_offline_release', { kind: 'merge_request', request_id: request.id, worktree_id: request.worktreeId,
        clone_id: request.cloneId, previous_verdict: request.verdict, outcome: request.verdict === 'allow' ? 'expired' : 'withdrawn', reason: OFFLINE_RELEASE_REASON }, now);
    }
    for (const row of abandoned) {
      await this.updateRows('gitWorktrees', [row.id], { status: 'abandoned', releasedAt: now, updatedAt: now,
        ...(offlineIds.has(row.id) ? { uncertaintyReason: OFFLINE_RELEASE_REASON } : {}) });
      if (offlineIds.has(row.id)) adminAudit(this.command().ctx, 'git_director.owner_offline_release', { kind: 'registration', worktree_id: row.id, clone_id: row.cloneId,
        session_id: row.agentSessionId, previous_status: row.status, previous_reason: row.uncertaintyReason,
        released_requests: orphaned.filter(request => request.worktreeId === row.id).map(request => request.id), reason: OFFLINE_RELEASE_REASON }, now);
      this.publish(db, 'expiry', row.cloneId);
      const live = orphaned.filter(request => request.worktreeId === row.id);
      await this.notify(db, { kind: 'registration_abandoned', clone: snapshot.table('gitClones').get(row.cloneId), worktree: row, audience: 'branch', includeActor: true, detail: { recheck_required: true, withdrawn_requests: live.map(request => request.id) } });
    }
    for (const row of expired) {
      await this.updateRows('gitMergeRequests', [row.id], { outcome: 'expired', completedAt: now, updatedAt: now,
        reason: 'Lease expired: it was never released with git_release.' });
      // The holder may still be merging: it has to learn that its lease is gone.
      await this.notify(db, { kind: 'lease_expired', clone: snapshot.table('gitClones').get(row.cloneId), worktree: snapshot.table('gitWorktrees').get(row.worktreeId), requestId: row.id, targetBranch: row.targetBranch, audience: 'branch', includeActor: true, detail: { recheck_required: true } });
      this.publish(db, 'lease', row.cloneId);
    }
    await this.archiveClones(db, archive, now);
    return Boolean(uncertain.length || recovered.length || expired.length || offlineIds.size || archive.length);
  }

  private get cloneArchiveDays(): number {
    const days = this.deps.cloneArchiveDays;
    return days !== undefined && Number.isFinite(days) && days >= 1 ? days : CLONE_ARCHIVE_DEFAULT_DAYS;
  }

  /**
   * Archive only. No notice goes out: by construction nobody is
   * registered in the clone, so there is no audience; the console and any
   * open listing are invalidated instead.
   */
  private async archiveClones(db: GitDirectorDb, clones: readonly GitClone[], now: string): Promise<void> {
    for (const clone of clones) {
      await this.updateRows('gitClones', [clone.id], { archivedAt: now, updatedAt: now });
      this.publish(db, 'archive', clone.id);
    }
  }

  /** A returning agent is evidence the clone is in use again. */
  private async reviveClone(tx: GitDirectorDb, clone: GitClone, now: string): Promise<GitClone> {
    if (!clone.archivedAt) return clone;
    await this.updateRows('gitClones', [clone.id], { archivedAt: null, lastSeenAt: now, updatedAt: now });
    this.publish(tx, 'clone', clone.id);
    return { ...clone, archivedAt: null, lastSeenAt: now, updatedAt: now };
  }

  // ── registration ──────────────────────────────────────────────────────────

  /**
   * Announce this worktree. Idempotent on (clone, worktree path).
   *
   * Re-registration under a different username or agent is the NORMAL case —
   * crash and restart, or two shells in one directory — so this is
   * last-writer-wins and reports `rebound: true` rather than refusing. It
   * deliberately does not copy `assertAddressRegistration`'s ForbiddenError from
   * agent-messaging.ts: that strictness protects a durable message queue bound to
   * an address, a worktree registration has no queue, and throwing would lock a
   * restarted agent out of its own directory until the TTL expired.
   *
   * The one refusal: a live registration that currently holds a merge lease. A
   * lease must never change hands by re-registering.
   */
  async register(args: Record<string, unknown>, host: Host, provenance?: GitProvenance): Promise<Record<string, unknown>> {
    const now = this.now();
    const worktreePath = normalizePath(requiredString(args, 'worktree_path'));
    let cloneDir = normalizePath(optionalString(args, 'clone_dir') ?? worktreePath);
    const repoRoot = normalizePath(optionalString(args, 'repo_root') ?? worktreePath);
    for (const [param, path] of Object.entries({
      worktree_path: worktreePath,
      clone_dir: cloneDir,
      repo_root: repoRoot,
    })) {
      if (!path.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(path)) {
        throw new ValidationError(`${param} must be absolute; use git rev-parse --path-format=absolute`, {
          param,
        });
      }
    }
    const remoteUrl = optionalString(args, 'remote_url');
    const branch = optionalString(args, 'branch', 255);
    const headSha = optionalString(args, 'head_sha', 64);
    const requestedUsername = optionalString(args, 'username', 255);
    const engineRaw = optionalString(args, 'engine', 16);
    const engine = isEngine(engineRaw) ? engineRaw : null;

    const worktreeHash = sha256Hex(worktreePath);
    const remoteKey = normalizeRemote(remoteUrl);

    return await this.transaction(async (tx) => {
      await lockClaimGate(tx);
      await this.sweepExpired(tx, now);

      // A refresh may omit clone_dir. Preserve the existing canonical mapping;
      // the server cannot discover a remote checkout's common directory itself.
      // An archived clone still counts: the agent is returning to it, and
      // falling back to worktree_path would mint a second clone beside it.
      if (args.clone_dir === undefined) {
        const view = this.snapshot(tx);
        const mappings = view.table('gitWorktrees').all().filter(row => row.hostId === host.id && row.worktreeHash === worktreeHash && row.status !== 'superseded').flatMap(row => { const clone = view.table('gitClones').get(row.cloneId); return clone ? [{clone}] : []; });
        const dirs = [...new Set(mappings.map((r) => r.clone.cloneDir))];
        if (dirs.length > 1) throw new ConflictError('Multiple clone mappings exist; pass the absolute clone_dir from git rev-parse --git-common-dir', 'git_director_worktree_ambiguous');
        if (dirs[0]) cloneDir = dirs[0];
      }
      const address: RegistrationAddress | null = provenance
        ? remoteAddress((await remoteGitOwner(tx, provenance, this.snapshot(tx))).session)
        : await this.resolveAddress(tx, host, requestedUsername, engine, worktreePath, {
            cloneDir: args.clone_dir === undefined ? null : cloneDir,
            branch,
          });
      const linkedRoot = address?.linkedRoot;
      const { clone, unarchived } = await this.upsertCloneLocked(tx, {
        host,
        cloneKey: sha256Hex(cloneDir),
        cloneDir,
        repoRoot: linkedRoot ?? repoRoot,
        preserveRepoRoot: Boolean(linkedRoot),
        remoteUrl,
        remoteKey: remoteKey ? sha256Hex(remoteKey) : null,
        now,
      });

      const registrations = (
        this.rows(tx, 'gitWorktrees')
      ).filter((row) => row.hostId === host.id && row.worktreeHash === worktreeHash);
      const superseded = registrations.filter((row) => row.cloneId !== clone.id && row.status !== 'superseded');
      for (const row of superseded) {
        if (['active','uncertain'].includes(row.status)) throw new ConflictError('Existing clone mapping retains exclusion; unregister it explicitly first', 'git_director_owner_uncertain');
        if (await this.liveLeaseForWorktree(tx, row.id, now)) {
          throw new ConflictError(
            'This path is registered under another clone with a live merge lease; release that lease first.',
            'git_director_lease_held',
          );
        }
      }
      const supersededRegistrations: Array<{ worktree_id: string; withdrawn_request_ids: string[] }> = [];
      for (const row of superseded) {
        const pending = await this.liveRequestsForWorktree(tx, row.id, now);
        if (pending.length)
          await this.updateRows('gitMergeRequests', pending.map((request) => request.id), { outcome: 'withdrawn', reason: 'Withdrawn by git_release or superseding registration; merge outcome is unknown.', completedAt: now, updatedAt: now });
        await this.updateRows('gitWorktrees', [row.id], { status: 'superseded', releasedAt: now, updatedAt: now });
        supersededRegistrations.push({ worktree_id: row.id, withdrawn_request_ids: pending.map(r => r.id) });
        this.publish(tx, 'worktree', row.cloneId);
        const previousClone = this.snapshot(tx).table('gitClones').get(row.cloneId);
        await this.notify(tx, { kind: 'registration_superseded', clone: previousClone, worktree: row, audience: 'branch', includeActor: true, detail: { withdrawn_requests: pending.map(r => r.id) } });
      }

      const username = requestedUsername ?? address?.username ?? 'unknown';
      const owner = ownerRuntimeFor(tx), state = this.snapshot(tx);
      const session = address ? state.sessions.get(address.sessionId) : undefined;
      const attachment = session ? nativeClaimAttachment(owner, session) : undefined;
      const existing = (
        this.rows(tx, 'gitWorktrees')
      ).find((row) => row.cloneId === clone.id && row.worktreeHash === worktreeHash);

      if ((!session || !attachment)) throw nativeRegistrationRequired('A current native instance attachment is required for registration');
      if (session && attachment) this.command().checks.push(snapshot => { const current=snapshot.sessions.get(session.id); if (!current || current.endedAt || current.bindingGeneration!==session.bindingGeneration || !nativeClaimAttachment(owner,current,attachment.scope.native_instance_id)) throw new ConflictError('Native instance disconnected before registration commit','git_director_owner_uncertain'); });
      const ownership = { ownershipMode: 'connection', nativeInstanceId: attachment!.scope.native_instance_id!, uncertaintyReason: null };

      const expiresAt = isoOffsetSeconds(REGISTRATION_TTL_SECONDS, new Date(now));
      if (!existing) {
        const id = randomUUID();
        await this.insertRow('gitWorktrees', {
          id,
          ...ownership,
          cloneId: clone.id,
          hostId: host.id,
          worktreePath,
          worktreeHash,
          username,
          engine,
          agentBusAddressId: address?.id ?? null,
          agentSessionId: address?.sessionId ?? null,
          agentBindingGeneration: address?.generation ?? null,
          branch,
          headSha,
          headObservedAt: headSha ? now : null,
          task: null,
          declaredPaths: null,
          targetBranch: null,
          status: 'active',
          registeredAt: now,
          heartbeatAt: now,
          expiresAt,
          releasedAt: null,
          createdAt: now,
          updatedAt: now,
        });
        this.publish(tx, 'worktree', clone.id);
        return {
          registered: true, ...(unarchived ? { clone_unarchived: true } : {}),
          superseded_registrations: supersededRegistrations,
          rebound: false,
          clone: this.cloneWire(clone, host),
          worktree_id: id,
          worktree_path: worktreePath,
          ...bindingWire(address),
          expires_at: null, ownership_mode: 'connection', presence_source: 'connection',
          peers: await this.peerWire(tx, clone.id, id),
        };
      }

      const resume = session && existing?.ownershipMode === 'connection' &&
        existing.status === 'uncertain' && existing.agentSessionId && existing.agentBindingGeneration !== null && existing.nativeInstanceId &&
        ['owner_restart','disconnected'].includes(existing.uncertaintyReason ?? '') &&
        resumedNativeAttachment(owner,state,existing.agentSessionId,existing.agentBindingGeneration,session);
      if (resume && owner && session && existing?.agentSessionId && existing.agentBindingGeneration !== null) {
        const previousId = existing.agentSessionId, previousGeneration = existing.agentBindingGeneration;
        this.command().checks.push(snapshot => {
          if (!resumedNativeAttachment(owner,snapshot,previousId,previousGeneration,session))
            throw new ConflictError('Native continuation proof changed','git_director_owner_uncertain');
        });
      }
      if (existing && ['active','uncertain'].includes(existing.status) && !resume && (existing.agentSessionId !== session!.id || existing.agentBindingGeneration !== session!.bindingGeneration || existing.nativeInstanceId !== attachment!.scope.native_instance_id)) throw new ConflictError('Existing registration retains exclusion until its original owner releases it.' + GIT_RECOVERY_GUIDANCE, 'git_director_owner_uncertain');
      const rebound =
        existing.username !== username ||
        (address?.id ?? null) !== (existing.agentBusAddressId ?? null) ||
        (existing.agentSessionId != null && (address?.sessionId ?? null) !== existing.agentSessionId) ||
        (existing.agentBindingGeneration != null && (address?.generation ?? null) !== existing.agentBindingGeneration);
      if (rebound && existing.status === 'active') {
        const lease = await this.liveLeaseForWorktree(tx, existing.id, now);
        if (lease) {
          throw new ConflictError(
            'That worktree is registered to another live agent and currently holds a merge lease; ' +
              'have the holder call git_release, or wait for the lease to expire.',
            'git_director_lease_held',
          );
        }
      }

      const reboundRequests = rebound ? await this.liveRequestsForWorktree(tx, existing.id, now) : [];
      if (reboundRequests.length) await this.updateRows('gitMergeRequests', reboundRequests.map(r => r.id), { outcome: 'withdrawn', reason: 'Withdrawn: registration owner binding changed.', completedAt: now, updatedAt: now });
      await this.updateRows('gitWorktrees', [existing.id], {
          ...ownership,
          username,
          engine,
          agentBusAddressId: address?.id ?? null,
          agentSessionId: address?.sessionId ?? null,
          agentBindingGeneration: address?.generation ?? null,
          branch,
          headSha,
          headObservedAt: headSha ? now : null,
          worktreePath,
          status: 'active',
          heartbeatAt: now,
          expiresAt,
          releasedAt: null,
          updatedAt: now,
        });
      this.publish(tx, 'worktree', clone.id);
      if (resume) this.command().ctx.write(owned => persistAuditLog(owned, { hostId: host.id, engine, action: 'git_registration.resumed', details: JSON.stringify({ worktree_id: existing.id, previous_session_id: existing.agentSessionId, session_id: session!.id, withdrawn_request_ids: reboundRequests.map(r => r.id) }), createdAt: now }));
      if (rebound) await this.notify(tx, { kind: 'registration_rebound', clone, worktree: existing, audience: 'owners', includeActor: true, detail: { withdrawn_request_ids: reboundRequests.map(r => r.id) } });
      return {
        registered: true, ...(unarchived ? { clone_unarchived: true } : {}),
        superseded_registrations: supersededRegistrations,
        rebound,
        withdrawn_request_ids: reboundRequests.map(r => r.id),
        clone: this.cloneWire(clone, host),
        worktree_id: existing.id,
        worktree_path: worktreePath,
        ...bindingWire(address),
        expires_at: null, ownership_mode: 'connection', presence_source: 'connection',
        peers: await this.peerWire(tx, clone.id, existing.id),
      };
    });
  }

  /**
   * Declare intent against an already-registered worktree: what you are about to
   * change and where you mean to merge it. Register is physical presence; join is
   * the plan. `paths` is what makes a later `wait` specific instead of a mutex.
   */
  async join(args: Record<string, unknown>, host: Host): Promise<Record<string, unknown>> {
    const now = this.now();
    const worktreePath = normalizePath(requiredString(args, 'worktree_path'));
    const task = optionalString(args, 'task', MAX_TASK_LENGTH);
    const targetBranch = optionalString(args, 'target_branch', 255);
    const paths = args.paths === undefined ? undefined : pathScope(args.paths, worktreePath).paths;

    return await this.transaction(async (tx) => {
      await lockClaimGate(tx);
      await this.sweepExpired(tx, now);
      const { clone, worktree } = await this.requireWorktree(tx, host, worktreePath, now);
      // requireWorktree proved the exact owning session (the same proof a
      // same-session git_register needs), so join restores an uncertain row —
      // status AND reason together, never "active (owner_restart)" — and says so.
      const restored = worktree.status !== 'active'
        ? { status: worktree.status, uncertainty_reason: worktree.uncertaintyReason ?? null } : null;
      await this.updateRows('gitWorktrees', [worktree.id], {
          task: task ?? worktree.task,
          targetBranch: targetBranch ?? worktree.targetBranch,
          declaredPaths: paths ?? worktree.declaredPaths,
          status: 'active',
          uncertaintyReason: null,
          ...({}),
          updatedAt: now,
        });
      this.publish(tx, 'worktree', clone.id);
      const previousPaths = declaredPaths(worktree.declaredPaths, worktree.worktreePath).sort();
      const nextPaths = [...(paths ?? previousPaths)].sort();
      const nextTarget = targetBranch ?? worktree.targetBranch;
      const { peerOverlap, stalePeerOverlap, ownOverlap } = splitPeerDeclarationOverlap(nextPaths, await this.livePeerDeclarations(tx, clone.id, [worktree.id], nextTarget ?? '', worktree.agentSessionId));
      if (nextTarget !== worktree.targetBranch || JSON.stringify(nextPaths) !== JSON.stringify(previousPaths)) {
        const previousOverlap = splitPeerDeclarationOverlap(previousPaths, await this.livePeerDeclarations(tx, clone.id, [worktree.id], worktree.targetBranch ?? '', worktree.agentSessionId)).peerOverlap;
        await this.notify(tx, { kind: 'work_scope_changed', clone, worktree, targetBranch: nextTarget, previousTargetBranch: worktree.targetBranch, audience: 'repository', detail: { previous_paths: previousPaths, paths: nextPaths, previous_peer_overlap: previousOverlap, peer_overlap: peerOverlap } });
      }
      return {
        joined: true,
        ...(restored ? { restored_registration: restored } : {}),
        peer_overlap: peerOverlap,
        ...(stalePeerOverlap.length ? { stale_peer_overlap: stalePeerOverlap } : {}),
        ...(ownOverlap.length ? { own_overlap: ownOverlap } : {}),
        clone: this.cloneWire(clone, host),
        worktree_id: worktree.id,
        task: task ?? worktree.task,
        target_branch: targetBranch ?? worktree.targetBranch,
        declared_paths: paths ?? declaredPaths(worktree.declaredPaths, worktree.worktreePath),
        expires_at: null,
        peers: await this.peerWire(tx, clone.id, worktree.id),
      };
    });
  }

  // ── discovery ─────────────────────────────────────────────────────────────

  /**
   * What is going on. Host-scoped by default because that is the question an
   * agent actually has ("who else is in my checkout"); `fleet` widens it to every
   * host, and `clone` narrows to one. The reply is a compact summary page by
   * default (`detail: "full"` restores every worktree, lease and stale row;
   * `limit`/`offset` page through clones, with `truncated` and `next_offset`).
   */
  async list(args: Record<string, unknown>, host: Host): Promise<Record<string, unknown>> {
    const now = this.now();
    const scopeRaw = String(args.scope ?? 'host').trim().toLowerCase();
    const scope = scopeRaw === 'fleet' || scopeRaw === 'clone' ? scopeRaw : 'host';
    const worktreePath = optionalString(args, 'worktree_path');
    // The Director never reads a worktree, so the HEAD it lists is only ever
    // what the agent last said. A heartbeat may carry a fresh report; without
    // one the stored head_sha and its head_observed_at stay exactly as they were
    // rather than being silently re-stamped as if re-observed.
    const reportedHead = optionalString(args, 'head_sha', 64);
    const reportedBranch = optionalString(args, 'branch', 255);

    // Watching counts as working. An agent that polls git_list to see whether a
    // peer has appeared is plainly still alive, and reaping it for "going quiet"
    // while it is looking straight at us would be the exact failure this feature
    // is supposed to prevent. Heartbeat first, THEN sweep, so the refresh cannot
    // lose a race with the reaper it is meant to outrun. Any scope: an agent
    // asking a fleet-wide question is no less present than one asking about its
    // own clone.
    if (worktreePath && (reportedHead || reportedBranch)) {
      const normalized = normalizePath(worktreePath);
      try {
        await this.transaction(async (tx) => {
      await lockClaimGate(tx);
          const { clone, worktree } = await this.requireWorktree(tx, host, normalized, now);
          if (reportedHead || reportedBranch) {
            await this.updateRows('gitWorktrees', [worktree.id], {
                ...(reportedHead ? { headSha: reportedHead, headObservedAt: now } : {}),
                ...(reportedBranch ? { branch: reportedBranch } : {}),
                updatedAt: now,
              });
            if (reportedBranch && reportedBranch !== worktree.branch) this.publish(tx, 'worktree', clone.id);
          }
        });
      } catch (error) {
        if (error instanceof ConflictError && error.code === 'git_director_worktree_ambiguous') throw error;
        // An unregistered path is not an error here — git_list is how an agent
        // looks around BEFORE it registers, and refusing that would invert the
        // order the guidance tells it to work in.
      }
    }

    await this.sweepForRead(now);

    const allClones = this.rows(this.deps.db, 'gitClones');
    const hostRows = this.snapshot().hosts.all();
    const fqdnById = new Map(hostRows.map((row) => [row.id, row.fqdn]));

    let clones = [...allClones];
    if (scope === 'host') clones = clones.filter((row) => row.hostId === host.id);
    if (scope === 'clone') {
      if (!worktreePath) {
        throw new ValidationError('worktree_path is required when scope is "clone"', {
          param: 'worktree_path',
        });
      }
      const owning = await this.cloneForWorktree(this.deps.db, host, normalizePath(worktreePath));
      clones = owning ? [owning] : [];
    }
    // Narrowing filters, applied within the scope: a busy host lists hundreds
    // of unrelated clones, and the pre-work question is about one repository.
    const remoteFilter = optionalString(args, 'remote_url');
    if (remoteFilter) {
      const normalized = normalizeRemote(remoteFilter);
      const key = normalized ? sha256Hex(normalized) : null;
      clones = clones.filter((row) => row.remoteKey !== null && row.remoteKey === key);
    }
    const cloneDirFilter = optionalString(args, 'clone_dir');
    if (cloneDirFilter) clones = clones.filter((row) => row.cloneDir === normalizePath(cloneDirFilter));
    clones.sort((a, b) => a.lastSeenAt < b.lastSeenAt ? 1 : -1);

    // Archived clones (dormant past GIT_DIRECTOR_CLONE_ARCHIVE_DAYS) are hidden
    // unless asked for, counted after the scope and narrowing filters so the
    // number answers "how many more would this query show". The caller's own
    // checkout and an explicit scope "clone" are always shown.
    const includeArchived = args.include_archived === true;
    const ownClone = worktreePath && scope !== 'clone' ? await this.cloneForWorktree(this.deps.db, host, normalizePath(worktreePath)) : null;
    let archivedOmitted = 0;
    if (scope !== 'clone' && !includeArchived) {
      const kept = clones.filter((row) => !row.archivedAt || row.id === ownClone?.id);
      archivedOmitted = clones.length - kept.length;
      clones = kept;
    }

    // Summary by default, full on request. A narrowed `clone` scope is one
    // checkout the caller named, so it keeps the full entry unless told otherwise.
    const detailRaw = String(args.detail ?? '').trim().toLowerCase();
    const detail = detailRaw === 'full' || detailRaw === 'summary' ? detailRaw : scope === 'clone' ? 'full' : 'summary';
    const limit = listInt(args.limit, 1, LIST_MAX_LIMIT, detail === 'full' ? LIST_MAX_LIMIT : LIST_SUMMARY_DEFAULT_LIMIT);
    const offset = listInt(args.offset, 0, Number.MAX_SAFE_INTEGER, 0);

    // The caller's own checkout leads the page, so the pre-work question is
    // answered on page one however many clones the host has.
    if (ownClone) {
      const at = clones.findIndex((row) => row.id === ownClone.id);
      if (at > 0) clones.unshift(...clones.splice(at, 1));
    }

    // A clone nobody is registered in and no lease holds is history, not
    // occupancy: hundreds of them (one per scratch clone ever registered) made
    // a fleet page 155 KB. They stay readable with include_idle or scope clone.
    // A registration retired within the last day still keeps its clone listed,
    // so "someone was just here and was reclaimed" is not hidden (staleWire).
    let idleOmitted = 0;
    if (scope !== 'clone' && args.include_idle !== true) {
      const recent = new Date(Date.parse(now) - IDLE_RECENT_RELEASE_MS).toISOString();
      const busy = new Set([
        ...(this.rows(this.deps.db, 'gitWorktrees'))
          .filter((row) => row.status === 'active' || row.status === 'uncertain' || (row.releasedAt ?? '') >= recent).map((row) => row.cloneId),
        ...(this.rows(this.deps.db, 'gitMergeRequests'))
          .filter((row) => row.verdict === 'allow' && !row.completedAt).map((row) => row.cloneId),
      ]);
      // Asking for archived clones is asking for idle ones: they are idle by definition.
      const kept = clones.filter((row) => busy.has(row.id) || row.id === ownClone?.id || Boolean(row.archivedAt));
      idleOmitted = clones.length - kept.length;
      clones = kept;
    }

    const total = clones.length;
    const out: Array<Record<string, unknown>> = [];
    for (const clone of clones.slice(offset, offset + limit)) {
      const entry = {
        ...this.cloneWire(clone, null),
        fqdn: fqdnById.get(clone.hostId) ?? null,
        worktrees: await this.worktreeWire(this.deps.db, clone.id),
        leases: await this.leaseWire(this.deps.db, clone.id, now),
        stale: await this.staleWire(this.deps.db, clone.id, now),
      };
      out.push(detail === 'full' ? entry : summarizeCloneEntry(entry));
    }
    const truncated = offset + out.length < total;
    return {
      scope,
      detail,
      coordination_revision: await this.notificationRevision(),
      clones: out,
      count: out.length,
      total,
      offset,
      limit,
      truncated,
      next_offset: truncated ? offset + out.length : null,
      idle_omitted: idleOmitted,
      archived_omitted: archivedOmitted,
    };
  }

  // ── the arbiter ───────────────────────────────────────────────────────────

  /**
   * Ask to merge. Returns a verdict and, when granted, the lease itself.
   *
   * `client_request_id` is the retry guard, not decoration: MCP tool calls get
   * retried and models re-call tools on ambiguous results, so without it a retry
   * mints a second queued row for the same worktree — inflating queue depth and
   * showing the arbiter a contender that does not exist. A repeat returns the
   * original row and its current verdict.
   */
  async requestMerge(args: Record<string, unknown>, host: Host): Promise<Record<string, unknown>> {
    const now = this.now();
    const worktreePath = normalizePath(requiredString(args, 'worktree_path'));
    const targetBranch = requiredString(args, 'target_branch', 255);
    const clientRequestId = requiredString(args, 'client_request_id', 191);
    const baseSha = optionalString(args, 'base_sha', 64);
    const headSha = optionalString(args, 'head_sha', 64);
    const scope = pathScope(args.changed_paths, worktreePath);

    return await this.decideAndRecord({
      host,
      now,
      worktreePath,
      targetBranch,
      clientRequestId,
      baseSha,
      headSha,
      scope,
    });
  }

  /**
   * Decide one merge request and write the outcome.
   *
   * Shared by `requestMerge` (which inserts a new row) and `mergeStatus`
   * (which re-decides an existing `wait` **in place**, via `updateRequestId`).
   * Polling used to insert a fresh row per call, which was wrong twice over: the
   * caller's `request_id` changed underneath them, and every poll counted as
   * another queued contender — so the queue the arbiter was shown grew the
   * longer somebody waited, describing a crowd that did not exist.
   */
  private async decideAndRecord(input: {
    host: Host;
    now: string;
    worktreePath: string;
    targetBranch: string;
    clientRequestId: string;
    baseSha: string | null;
    headSha: string | null;
    scope: PathScope;
    updateRequestId?: string;
  }): Promise<Record<string, unknown>> {
    const { host, worktreePath, targetBranch, clientRequestId, baseSha, headSha, scope } = input;
    const changedPaths = scope.paths;
    const now = input.now;
    const updateRequestId = input.updateRequestId ?? null;

    const decision = await this.transaction(async (tx) => {
      await lockClaimGate(tx);
      await this.sweepExpired(tx, now);
      const observedRequest = updateRequestId === null ? null : await this.requireRequest(tx, updateRequestId, host);
      // A release/operator decision may have won after mergeStatus read wait.
      if (observedRequest && (observedRequest.completedAt || observedRequest.verdict !== 'wait'))
        return { request: observedRequest, replayed: true as const, brief: null };
      const { clone, worktree } = await this.requireWorktree(tx, host, worktreePath, now);
      // Before the claim guard: its refusal would otherwise mask this cause.
      if (worktree.status !== 'active') throw registrationNotActive(worktree);
      await guardGitMutation(tx, clone, worktree, targetBranch, changedPaths, this.snapshot(tx));
      this.requireRegistrationProof(worktree);

      // Skipped when re-deciding: the row we are about to update carries this
      // very `client_request_id`, so the retry guard would find itself and
      // short-circuit into "replayed" — a poll that could never change its own
      // verdict.
      let replay = updateRequestId !== null ? undefined : (
        this.rows(tx, 'gitMergeRequests')
      ).find(
        (row) => row.worktreeId === worktree.id && row.clientRequestId === clientRequestId,
      );
      if (!replay && updateRequestId === null && this.snapshot(tx)) replay = (await this.deps.db.select().from(gitMergeRequests).where(and(eq(gitMergeRequests.worktreeId,worktree.id),eq(gitMergeRequests.clientRequestId,clientRequestId))).limit(1))[0];
      if (replay) {
        assertSameMerge(replay, worktreePath, input);
        return { clone, worktree, request: replay, replayed: true as const, brief: null as MergeBrief | null };
      }

      const holderRow = await this.liveLeaseForClone(tx, clone.id, targetBranch, now);
      const queued = await this.queuedForClone(tx, clone.id, targetBranch, now, updateRequestId);
      const holderWorktree = holderRow
        ? ((this.rows(tx, 'gitWorktrees').filter(row => row.id === holderRow.worktreeId))).find(
            (row) => row.id === holderRow.worktreeId,
          ) ?? null
        : null;

      const overlap = overlappingPaths(changedPaths, holderPaths(holderRow, holderWorktree));
      const contended = Boolean(holderRow) || overlap.length > 0;

      const brief: MergeBrief | null = contended
        ? {
            target_branch: targetBranch,
            requester: {
              worktree_path: worktree.worktreePath,
              branch: worktree.branch,
              username: worktree.username,
              task: worktree.task,
              held_for_seconds: null,
            },
            holder: holderWorktree
              ? {
                  worktree_path: holderWorktree.worktreePath,
                  branch: holderWorktree.branch,
                  username: holderWorktree.username,
                  task: holderWorktree.task,
                  held_for_seconds: secondsBetween(holderRow?.decidedAt ?? null, now),
                }
              : null,
            overlap,
            requester_path_count: scope.count,
            queue_depth: queued.length,
          }
        : null;

      void contended;
      return { clone, worktree, observedRequest, request: null, replayed: false as const, brief };
    });

    if (decision.replayed) {
      return this.requestWire(decision.request, { replayed: true });
    }

    // The judge runs OUTSIDE the owner command. A model call can take seconds, and
    // holding the command across it would serialize every unrelated request
    // behind one inference.
    let judged: JudgeVerdict | null = null;
    let model: string | null = null;
    if (decision.brief) {
      const judge = this.deps.judge;
      if (judge) {
        model = await this.getModel();
        try {
          judged = normalizeJudgeVerdict(await judge.judge(decision.brief));
        } catch {
          judged = null;
        }
      }
    }

    return await this.transaction(async (tx) => {
      await lockClaimGate(tx);
      const now2 = this.now();
      const [clone] = (this.rows(tx, 'gitClones').filter(row => row.id === decision.clone.id));
      if (!clone || clone.archivedAt || clone.hostId !== host.id || clone.cloneDir !== decision.clone.cloneDir)
        throw new ConflictError('Clone changed while the merge was being judged', 'git_director_clone_changed');
      const existing = updateRequestId === null
        ? (this.rows(tx, 'gitMergeRequests')).find((row) => row.worktreeId === decision.worktree.id && row.clientRequestId === clientRequestId) ?? null
        : await this.requireRequest(tx, updateRequestId, host);
      // The arbiter ran without locks. Never overwrite a newer decision (even
      // a nonterminal operator allow/wait), or renew a retried grant by accident.
      if (existing && updateRequestId !== null && JSON.stringify(existing) !== JSON.stringify(decision.observedRequest)) {
        return this.requestWire(existing, { replayed: true }, tx);
      }
      const [worktree] = (this.rows(tx, 'gitWorktrees').filter(row => row.id === decision.worktree.id));
      // Name what moved: callers otherwise guess (often "stale HEAD", which is
      // not compared here at all) and retry blind.
      const changed: Array<[string, string]> = !worktree ? [['registration', 'registration removed']] : [
        ...(worktree.status !== 'active' ? [['status', `status ${worktree.status}${worktree.uncertaintyReason ? ` (${worktree.uncertaintyReason})` : ''}`] as [string, string]] : []),
        ...(worktree.cloneId !== clone.id ? [['clone', 'clone mapping'] as [string, string]] : []),
        ...(worktree.worktreePath !== worktreePath ? [['worktree_path', 'worktree_path'] as [string, string]] : []),
        ...((!this.registrationProof(worktree))
          ? [['ownership_proof', 'native ownership proof lost'] as [string, string]] : []),
        ...(worktree.username !== decision.worktree.username || worktree.engine !== decision.worktree.engine ||
          worktree.agentBusAddressId !== decision.worktree.agentBusAddressId ||
          worktree.agentSessionId !== decision.worktree.agentSessionId ||
          worktree.agentBindingGeneration !== decision.worktree.agentBindingGeneration
          ? [['binding', 'owner binding (username/engine/session) re-registered'] as [string, string]] : []),
      ];
      if (!worktree || changed.length)
        throw new ConflictError(
          `Worktree registration changed while the merge was being judged: ${changed.map(([, text]) => text).join('; ')}. ` +
            'HEAD is not part of this check. Re-run git_register for this worktree_path from the owning session, then retry the same client_request_id.',
          'git_director_worktree_changed',
          { changed: changed.map(([field]) => field) },
        );
      await guardGitMutation(tx, clone, worktree, targetBranch, changedPaths, this.snapshot(tx));
      this.requireRegistrationProof(worktree);

      if (existing && updateRequestId === null) {
        assertSameMerge(existing, worktreePath, input);
        return this.requestWire(existing, { replayed: true }, tx);
      }

      // Re-read inside the command: the holder may have released while the judge ran.
      const holderRow = await this.liveLeaseForClone(tx, clone.id, targetBranch, now2);
      const queued = await this.queuedForClone(tx, clone.id, targetBranch, now2, updateRequestId);
      const holderWorktree = holderRow
        ? ((this.rows(tx, 'gitWorktrees').filter(row => row.id === holderRow.worktreeId))).find(
            (row) => row.id === holderRow.worktreeId,
          ) ?? null
        : null;
      const holderOverlap = overlappingPaths(changedPaths, holderPaths(holderRow, holderWorktree));
      // Live peers' git_join declarations are reported, not arbitrated (see
      // resolveVerdict). Before this, a peer without the lease never counted and
      // the reason claimed "no declared paths overlap" over its declarations.
      // Possibly stale peers (uncertain, owner not attached) stay out of the
      // reason, the stored `overlap` and the notice recipients; the fresh
      // response still names them as `stale_peer_overlap`. The requester's own
      // other registrations are no peers either: only the reason and the fresh
      // response (`own_overlap`) name them, so an agent never notifies or
      // coordinates with itself.
      const { peerOverlap, stalePeerOverlap, ownOverlap } = splitPeerDeclarationOverlap(
        changedPaths,
        await this.livePeerDeclarations(tx, clone.id, [worktree.id, holderRow?.worktreeId ?? null], targetBranch, worktree.agentSessionId),
      );
      const overlap = [...new Set([...holderOverlap, ...peerOverlap.flatMap((peer) => peer.paths)])].sort();

      // The authorization column stays an ordinary bounded array, also for older readers.
      const storedOverlap = scope.digest
        ? { paths: overlap, reported_count: scope.count, reported_sha256: scope.digest }
        : overlap.length ? overlap : null;

      const resolved = resolveVerdict({
        holderPresent: Boolean(holderRow),
        holderOwn: holderRow && (holderRow.worktreeId === worktree.id ||
            (worktree.agentSessionId != null && holderWorktree?.agentSessionId === worktree.agentSessionId))
          ? { request_id: holderRow.id, same_worktree: holderRow.worktreeId === worktree.id }
          : null,
        overlap: holderOverlap,
        peerOverlap,
        ownOverlap,
        judged,
        judgeConsulted: Boolean(decision.brief),
      });

      const id = updateRequestId ?? randomUUID();
      const leaseExpiresAt =
        resolved.verdict === 'allow' ? isoOffsetSeconds(LEASE_TTL_SECONDS, new Date(now2)) : null;
      const row = {
        id,
        cloneId: clone.id,
        worktreeId: worktree.id,
        clientRequestId,
        targetBranch,
        baseSha,
        headSha,
        changedPaths: existing?.changedPaths ?? (changedPaths.length > 0 ? changedPaths : null),
        verdict: resolved.verdict,
        decidedBy: resolved.decidedBy,
        reason: resolved.reason,
        overlap: storedOverlap,
        holderWorktreeId: holderRow?.worktreeId ?? null,
        model: resolved.decidedBy === 'llm' ? model : null,
        leaseExpiresAt,
        // On a re-decide this is only used for the response; the UPDATE below
        // deliberately does not write it, so "waiting since" stays the first ask.
        requestedAt: existing?.requestedAt ?? now2,
        decidedAt: now2,
        renewedAt: updateRequestId === null ? null : now2,
        outcome: resolved.verdict === 'deny' ? 'denied' : null,
        completedAt: resolved.verdict === 'deny' ? now2 : null,
        createdAt: existing?.createdAt ?? now2,
        updatedAt: now2,
      };
      if (updateRequestId !== null) {
        // Re-decide in place. `requestedAt` is deliberately preserved: it is when
        // the caller first asked, which is what queue order and "how long has
        // this been waiting" both depend on.
        await this.updateRows('gitMergeRequests', [updateRequestId], {
            verdict: resolved.verdict,
            decidedBy: resolved.decidedBy,
            reason: resolved.reason,
            overlap: storedOverlap,
            holderWorktreeId: holderRow?.worktreeId ?? null,
            model: resolved.decidedBy === 'llm' ? model : null,
            leaseExpiresAt,
            decidedAt: now2,
            renewedAt: now2,
            outcome: resolved.verdict === 'deny' ? 'denied' : null,
            completedAt: resolved.verdict === 'deny' ? now2 : null,
            updatedAt: now2,
          });
        await this.updateRows('gitWorktrees', [worktree.id], { heartbeatAt: now2, updatedAt: now2 });
        this.publish(tx, 'merge_request', clone.id);
        if (existing?.verdict !== resolved.verdict || existing?.holderWorktreeId !== (holderRow?.worktreeId ?? null) || JSON.stringify(readOverlap(existing?.overlap)) !== JSON.stringify(overlap)) await this.notify(tx, { kind: 'merge_decision_changed', clone, worktree, targetBranch, requestId: id, audience: 'branch', ownerWorktrees: holderWorktree ? [holderWorktree] : [], detail: { verdict: resolved.verdict, peer_overlap: peerOverlap } });
        return this.requestWire(row as unknown as GitMergeRequest, {
          replayed: false,
          holder: holderWorktree,
          queueDepth: queued.length,
          peerOverlap,
          stalePeerOverlap,
          ownOverlap,
        }, tx);
      }
      try {
        await this.insertRow('gitMergeRequests', row);
      } catch {
        // Lost the idempotency race with a concurrent retry: return theirs.
        const winner = (
          await tx
            .select()
            .from(gitMergeRequests)
            .where(
              and(
                eq(gitMergeRequests.worktreeId, worktree.id),
                eq(gitMergeRequests.clientRequestId, clientRequestId),
              ),
            )
            .limit(1)
        ).find((r) => r.worktreeId === worktree.id && r.clientRequestId === clientRequestId);
        if (winner) {
          assertSameMerge(winner, worktreePath, input);
          return this.requestWire(winner, { replayed: true }, tx);
        }
        throw new ConflictError('Merge request could not be recorded', 'git_director_conflict');
      }

      await this.updateRows('gitWorktrees', [worktree.id], { targetBranch, heartbeatAt: now2, updatedAt: now2 });
      this.publish(tx, 'merge_request', clone.id);
      const overlapIds = peerOverlap.map(peer => peer.worktree_id);
      const overlappingPeers = overlapIds.length ? this.rows(tx, 'gitWorktrees').filter(row => overlapIds.includes(row.id)) : [];
      await this.notify(tx, { kind: 'merge_requested', clone, worktree, targetBranch, requestId: id, audience: 'owners', ownerWorktrees: [...(holderWorktree ? [holderWorktree] : []), ...overlappingPeers], detail: { verdict: resolved.verdict, peer_overlap: peerOverlap } });

      return this.requestWire(row as unknown as GitMergeRequest, {
        replayed: false,
        holder: holderWorktree,
        queueDepth: queued.length,
        peerOverlap,
        stalePeerOverlap,
        ownOverlap,
      }, tx);
    });
  }

  /**
   * Re-decide a `wait`, or renew a live lease.
   *
   * Promotion remains poll-driven. State-change notices ask eligible live
   * waiters to recheck; they never grant or renew a lease. Expiry remains
   * sweep-on-read, so callers retain polling even when messaging is enabled.
   */
  async mergeStatus(args: Record<string, unknown>, host: Host): Promise<Record<string, unknown>> {
    const requestId = requiredString(args, 'request_id', 36);
    const now = this.now();

    await this.sweepForRead(now);
    const request=await this.requireRequest(this.deps.db,requestId,host);
    if (request.verdict === 'allow' && !request.completedAt) {
      const snapshot = this.snapshot();
      const worktree = snapshot.table('gitWorktrees').get(request.worktreeId);
      const clone = snapshot.table('gitClones').get(request.cloneId);
      if (!worktree || !clone) throw new ConflictError('Registration missing', 'git_director_owner_uncertain');
      if (worktree.status !== 'active') throw registrationNotActive(worktree);
      this.requireRegistrationProof(worktree);
      await guardGitMutation(this.deps.db, clone, worktree, request.targetBranch, storedScope(request.changedPaths, worktree.worktreePath).paths, snapshot);
    }
    if(request.verdict!=='wait'||request.completedAt)return this.requestWire(request,{renewed:false});
    const inputs=this.waitInputs(request);
    if(this.evaluatedWaits.get(request)===inputs)return this.requestWire(request,{renewed:false});
    // A waiting request re-runs the full decision against current state, and
    // writes the answer back onto the SAME row. Polling must not mint rows: the
    // caller's `request_id` would change underneath them, and each poll would
    // count as another queued contender — inflating the queue the arbiter is
    // shown the longer somebody waits.
    const worktree=this.snapshot().table('gitWorktrees').get(request.worktreeId);
    if(!worktree||!this.registrationProof(worktree))return this.requestWire(request,{renewed:false});
    const result=await this.decideAndRecord({host,now,worktreePath:worktree.worktreePath,targetBranch:request.targetBranch,clientRequestId:request.clientRequestId,baseSha:request.baseSha,headSha:request.headSha,scope:mergeScope(request,worktree.worktreePath),updateRequestId:request.id});
    const decided=this.snapshot().table('gitMergeRequests').get(request.id);
    if(decided?.verdict==='wait'&&!decided.completedAt)this.evaluatedWaits.set(decided,this.waitInputs(decided));
    return result;
  }

  /** Release a lease, a queued request, or the registration itself. */
  async release(args: Record<string, unknown>, host: Host): Promise<Record<string, unknown>> {
    const now = this.now();
    const requestId = optionalString(args, 'request_id', 36);
    const worktreePath = optionalString(args, 'worktree_path');
    const deregister = args.deregister === true;
    const correctionReason = optionalString(args, 'correction_reason', 1000);
    const correctionId = optionalString(args, 'correction_id', 36);
    if ((correctionReason || correctionId) && (!correctionReason || !correctionId || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(correctionId))) throw new ValidationError('An outcome correction requires correction_reason and a UUID correction_id');
    const outcome = optionalString(args, 'outcome', 32) ?? 'unknown';
    const targetHeadSha = optionalString(args, 'target_head_sha', 64);
    if (!['merged', 'aborted', 'unknown'].includes(outcome)) throw new ValidationError('outcome must be merged, aborted or unknown');
    if (args.outcome !== undefined && (!requestId || !worktreePath)) throw new ValidationError('request_id and worktree_path are required for a reported outcome');
    if (outcome === 'merged' && !targetHeadSha) throw new ValidationError('target_head_sha is required for a reported merge');
    const shaProblem = outcome === 'merged' ? reportedShaProblem(targetHeadSha!) : null;
    if (shaProblem) throw new ValidationError(shaProblem);
    if (!requestId && !worktreePath) {
      throw new ValidationError('request_id or worktree_path is required', { param: 'request_id' });
    }

    return await this.transaction(async (tx) => {
      await lockClaimGate(tx);
      await this.sweepExpired(tx, now);
      let released = 0;
      let cloneId: string | null = null;
      const releasedRequests: GitMergeRequest[] = [];
      let reported: GitMergeRequest | null = null;

      if (requestId) {
        const request = await this.requireRequest(tx, requestId, host);
        const registration=this.snapshot(tx).table('gitWorktrees').get(request.worktreeId); if(!registration) throw new ConflictError('Registration missing','git_director_owner_uncertain'); this.requireRegistrationProof(registration, true);
        cloneId = request.cloneId;
        if (args.outcome !== undefined) {
          const [owner] = (this.rows(tx, 'gitWorktrees').filter(row => row.id === request.worktreeId));
          if (!owner || owner.worktreePath !== normalizePath(worktreePath!)) throw new ValidationError('worktree_path does not match the reported request');
          if (outcome === 'merged' && !request.leaseExpiresAt) throw new ValidationError('A merged report requires a request that held a lease');
          if (correctionReason) {
            if (deregister || outcome !== 'merged' || request.reportedOutcome !== 'merged' || !request.completedAt)
              throw new ValidationError('Corrections require an already completed merged report and cannot release or deregister anything');
            const [existing] = await tx.select().from(adminEvents).where(and(
              eq(adminEvents.type, 'git_director.outcome_correction'), eq(adminEvents.hostId, host.id),
              sql`JSON_UNQUOTE(JSON_EXTRACT(${adminEvents.payload}, '$.correction_id')) = ${correctionId}`,
            )).limit(1);
            const correction = { correction_id: correctionId, request_id: request.id, original_target_head_sha: request.reportedTargetHeadSha,
              corrected_target_head_sha: targetHeadSha, reason: correctionReason, evidence: 'agent_reported', verified: false };
            if (existing && Object.entries(correction).some(([key, value]) => (existing.payload as Record<string, unknown>)?.[key] !== value))
              throw new ConflictError('Correction ID reused with different evidence', 'git_director_outcome_conflict');
            if (!existing) { const context=this.command().ctx; adminAudit(context,'git_director.outcome_correction',correction,now,host.id); }
            return { released: 0, deregistered: false, corrected: true, replayed: Boolean(existing), correction };
          }
          const refinement = request.reportedOutcome === 'unknown' && outcome !== 'unknown';
          if (!refinement && request.reportedOutcome != null && (request.reportedOutcome !== outcome || request.reportedTargetHeadSha !== targetHeadSha)) {
            throw new ConflictError('A different outcome was already reported for this request', 'git_director_outcome_conflict');
          }
          if (request.reportedOutcome == null || refinement) {
            // A report is also how the request ended; a refinement of a completed request corrects its outcome.
            await this.updateRows('gitMergeRequests', [request.id], { reportedOutcome: outcome, reportedTargetHeadSha: targetHeadSha, outcomeReportedAt: now, updatedAt: now,
              ...(request.completedAt && outcome !== 'unknown' ? { outcome: outcomeOfReport(outcome) } : {}) });
            reported = request;
          }
        }
        if (!request.completedAt) {
          await this.updateRows('gitMergeRequests', [request.id], { outcome: outcomeOfReport(outcome),
            reason: outcome === 'unknown' ? 'Withdrawn by git_release or superseding registration; merge outcome is unknown.' : `Released by git_release; the agent reported its merge as ${outcome}.`,
            completedAt: now, updatedAt: now });
          released += 1;
          releasedRequests.push(request);
        }
      }

      if (worktreePath) {
        const worktree = await this.worktreeForPath(tx, host, normalizePath(worktreePath));
        const clone = await this.cloneForWorktree(tx, host, normalizePath(worktreePath));
        if (!worktree || !clone) throw new NotFoundError('Worktree not registered', 'git_director_worktree_not_found');
        this.requireRegistrationProof(worktree, true);
        cloneId = clone.id;
        const live = args.outcome !== undefined && requestId && !deregister ? [] : await this.liveRequestsForWorktree(tx, worktree.id, now);
        if (live.length > 0) {
          await this.updateRows('gitMergeRequests', live.map((row) => row.id), { outcome: 'withdrawn', reason: 'Withdrawn by git_release or superseding registration; merge outcome is unknown.', completedAt: now, updatedAt: now });
          released += live.length;
          releasedRequests.push(...live);
        }
        if (deregister) {
          await this.updateRows('gitWorktrees', [worktree.id], { status: 'released', releasedAt: now, updatedAt: now });
        }
      }

      for (const request of releasedRequests) {
        const [clone] = (this.rows(tx, 'gitClones').filter(row => row.id === request.cloneId));
        const [worktree] = (this.rows(tx, 'gitWorktrees').filter(row => row.id === request.worktreeId));
        if (reported?.id !== request.id) await this.notify(tx, { kind: 'merge_released', clone, worktree, targetBranch: request.targetBranch, requestId: request.id, audience: 'branch', detail: { recheck_required: true, merge_outcome: 'unknown' } });
      }
      if (reported) {
        const [clone] = (this.rows(tx, 'gitClones').filter(row => row.id === reported.cloneId));
        const [worktree] = (this.rows(tx, 'gitWorktrees').filter(row => row.id === reported.worktreeId));
        await this.notify(tx, { kind: 'merge_reported', clone, worktree, targetBranch: reported.targetBranch, requestId: reported.id, audience: outcome === 'merged' ? 'repository' : 'branch', detail: { recheck_required: true, merge_outcome: outcome, target_head_sha: targetHeadSha, evidence: 'agent_reported', verified: false } });
      }
      if (cloneId) this.publish(tx, 'release', cloneId);
      return { released, deregistered: deregister, reported: Boolean(reported), evidence: reported ? 'agent_reported' : null };
    });
  }

  // ── admin surface ─────────────────────────────────────────────────────────

  /**
   * The console's registry listing: every live clone with its worktrees, open
   * leases, retired registrations and recent decisions.
   *
   * Four set-based reads however many clones there are. This used to run four
   * queries per clone in sequence, and a fleet that has registered several
   * hundred clones (most of them dormant) spent seconds on round trips before
   * the page could show anything.
   */
  async adminClones(): Promise<Array<Record<string, unknown>>> {
    const db = this.deps.db;
    const now = this.now();
    await this.sweepForRead(now);
    const snapshot = this.snapshot(db);
    const clones = snapshot.table('gitClones').all().filter(row => !row.archivedAt).sort((a,b)=>b.lastSeenAt.localeCompare(a.lastSeenAt));
    // The name of the agent that registered a worktree: on one host every agent usually runs as the
    // same OS user, so `username` alone does not tell them apart.
    const named = (rows: Array<Record<string, unknown>>) => rows.map((row) => {
      const sessionId = snapshot.table('gitWorktrees').get(String(row['worktree_id']))?.agentSessionId;
      const name = sessionId ? snapshot.table('agentSessions').get(sessionId)?.launchName : null;
      return name ? { ...row, agent_name: name } : row;
    });
    return Promise.all(clones.map(async clone => ({...this.cloneWire(clone,null), fqdn:snapshot.hosts.get(clone.hostId)?.fqdn??null, worktrees:named(await this.worktreeWire(db,clone.id)), leases:await this.leaseWire(db,clone.id,now), stale:named(await this.adminStaleWire(db,clone.id)), recent:await this.recentWire(db,clone.id)})));
  }

  /**
   * Operator force-allow / force-deny from the console. Writes
   * `decided_by: 'operator'` so the audit trail never attributes a human's call
   * to the model.
   */
  async adminDecide(requestId: string, verdict: 'allow' | 'deny', reason: string | null): Promise<Record<string, unknown>> {
    if (verdict !== 'allow' && verdict !== 'deny') {
      throw new ValidationError('verdict must be "allow" or "deny"', { param: 'verdict' });
    }
    return await this.transaction(async (tx) => {
      await lockClaimGate(tx);
      const now = this.now();
      await this.sweepExpired(tx, now);
      const rows = this.rows(tx, 'gitMergeRequests');
      const request = rows.find((row) => row.id === requestId);
      if (!request) throw new NotFoundError('Merge request not found', 'git_director_request_not_found');
      if (request.completedAt || !['allow', 'wait'].includes(request.verdict))
        throw new ConflictError('Completed merge requests cannot be overridden', 'git_director_request_completed');
      const [clone] = (this.rows(tx, 'gitClones').filter(row => row.id === request.cloneId));
      const [worktree] = (this.rows(tx, 'gitWorktrees').filter(row => row.id === request.worktreeId));
      if (verdict === 'allow') {
        if (!clone || clone.archivedAt || !worktree || worktree.status !== 'active' || worktree.cloneId !== clone.id)
          throw new ConflictError('An active worktree is required for a merge lease', 'git_director_worktree_inactive');
        await guardGitMutation(tx, clone, worktree, request.targetBranch, storedScope(request.changedPaths, worktree.worktreePath).paths, this.snapshot(tx));
        this.requireRegistrationProof(worktree);
        if (await this.liveLeaseForClone(tx, clone.id, request.targetBranch, now, request.id))
          throw new ConflictError('Another request holds the lease on this branch', 'git_director_lease_held');
      }
      const leaseExpiresAt = verdict === 'allow'
        ? request.verdict === 'allow' ? request.leaseExpiresAt : isoOffsetSeconds(LEASE_TTL_SECONDS, new Date(now))
        : null;
      await this.updateRows('gitMergeRequests', [requestId], {
          verdict,
          decidedBy: 'operator',
          reason: reason?.trim() || `Forced ${verdict} by an operator from the console.`,
          leaseExpiresAt,
          decidedAt: now,
          outcome: verdict === 'deny' ? 'denied' : null,
          completedAt: verdict === 'deny' ? now : null,
          updatedAt: now,
        });
      this.publish(tx, 'decision', request.cloneId);
      if (request.verdict !== verdict || request.decidedBy !== 'operator' || request.reason !== (reason?.trim() || `Forced ${verdict} by an operator from the console.`)) {
        const grants = (this.rows(tx, 'gitMergeRequests').filter(row => row.cloneId === request.cloneId));
        const holderIds = grants.filter(r => r.verdict === 'allow' && !r.completedAt && r.targetBranch === request.targetBranch && !isExpired(r.leaseExpiresAt, now)).map(r => r.worktreeId);
        const holders = holderIds.length ? this.rows(tx, 'gitWorktrees').filter(row => holderIds.includes(row.id)) : [];
        await this.notify(tx, { kind: 'operator_decision', clone, worktree, targetBranch: request.targetBranch, requestId, audience: 'branch', includeActor: true, ownerWorktrees: holders, detail: { verdict, recheck_required: true, other_leases_revoked: false } });
      }
      const updated = ((this.rows(tx, 'gitMergeRequests').filter(row => row.id === requestId))).find(
        (row) => row.id === requestId,
      );
      return this.requestWire(updated ?? request, {}, tx);
    });
  }

  /**
   * Operator eviction of a forgotten registration.
   *
   * The automatic paths cover an agent whose session the fleet can see died, and
   * one that went quiet past its TTL. Neither covers the case a human is
   * actually looking at: a registration that is technically alive — a wrapper
   * still attached, the TTL still running — belonging to something nobody
   * believes is still working. Waiting out a TTL you can see is the wrong answer
   * when you already know, so the console gets a direct release.
   *
   * Drops the registration and withdraws everything it had outstanding, so a
   * branch it was sitting on frees immediately rather than on the lease TTL.
   */
  async adminEvictWorktree(worktreeId: string): Promise<Record<string, unknown>> {
    const now = this.now();
    return await this.transaction(async (tx) => {
      await lockClaimGate(tx);
      const rows = (this.rows(tx, 'gitWorktrees').filter(row => row.id === worktreeId));
      const worktree = rows.find((row) => row.id === worktreeId);
      if (!worktree) throw new NotFoundError('Worktree not found', 'git_director_worktree_not_found');

      const live = await this.liveRequestsForWorktree(tx, worktree.id, now);
      if (live.length > 0) {
        await this.updateRows('gitMergeRequests', live.map((row) => row.id), {
            outcome: 'withdrawn',
            completedAt: now,
            reason: 'Withdrawn: an operator evicted the holding registration from the console.',
            updatedAt: now,
          });
      }
      await this.updateRows('gitWorktrees', [worktree.id], { status: 'released', releasedAt: now, updatedAt: now });
      this.publish(tx, 'evict', worktree.cloneId);
      if (['active','uncertain'].includes(worktree.status) || live.length) {
        const [clone] = (this.rows(tx, 'gitClones').filter(row => row.id === worktree.cloneId));
        await this.notify(tx, { kind: 'operator_eviction', clone, worktree, audience: 'branch', includeActor: true, detail: { recheck_required: true, withdrawn_requests: live.map(r => r.id) } });
      }
      return { evicted: true, worktree_id: worktree.id, released: live.length };
    });
  }

  // ── internals ─────────────────────────────────────────────────────────────

  private async upsertCloneLocked(
    tx: GitDirectorDb,
    input: {
      host: Host;
      cloneKey: string;
      cloneDir: string;
      repoRoot: string;
      preserveRepoRoot: boolean;
      remoteUrl: string | null;
      remoteKey: string | null;
      now: string;
    },
  ): Promise<{ clone: GitClone; unarchived: boolean }> {
    const rows = this.rows(tx, 'gitClones');
    const existing = rows.find(
      (row) => row.hostId === input.host.id && row.cloneKey === input.cloneKey,
    );
    if (existing) {
      // remote_key groups clones and scopes repository notices. A re-register
      // with a remote naming a different repository (a typo, or another remote
      // than origin) must not silently re-home a clone that agents are using;
      // a genuine move is accepted once nobody is registered in it.
      if (input.remoteKey && existing.remoteKey && input.remoteKey !== existing.remoteKey) {
        const live = (this.rows(tx, 'gitWorktrees'))
          .filter((row) => row.cloneId === existing.id && ['active', 'uncertain'].includes(row.status));
        if (live.length)
          throw new ConflictError(
            `This clone (${existing.cloneDir}) is recorded with remote_url ${existing.remoteUrl ?? '(unknown)'}, and ` +
              `${input.remoteUrl} names a different repository. Pass the output of \`git remote get-url origin\`, or omit ` +
              'remote_url to keep the recorded one. If origin really moved, every live registration in this clone ' +
              `(${live.length}) must git_release with deregister:true first.`,
            'git_director_remote_mismatch',
            { recorded_remote_url: existing.remoteUrl, remote_url: input.remoteUrl, live_registrations: live.length },
          );
      }
      const repoRoot = input.preserveRepoRoot ? existing.repoRoot : input.repoRoot;
      await this.updateRows('gitClones', [existing.id], {
          repoRoot,
          remoteUrl: input.remoteUrl ?? existing.remoteUrl,
          remoteKey: input.remoteKey ?? existing.remoteKey,
          lastSeenAt: input.now,
          archivedAt: null,
          updatedAt: input.now,
        });
      // Re-registering is how an archived clone comes back: same row, same
      // registrations and merge history, visible to git_list again.
      if (existing.archivedAt) this.publish(tx, 'clone', existing.id);
      return {
        clone: {
          ...existing,
          repoRoot,
          remoteUrl: input.remoteUrl ?? existing.remoteUrl,
          remoteKey: input.remoteKey ?? existing.remoteKey,
          lastSeenAt: input.now,
          archivedAt: null,
        },
        unarchived: Boolean(existing.archivedAt),
      };
    }
    const clone: GitClone = {
      id: randomUUID(),
      hostId: input.host.id,
      cloneKey: input.cloneKey,
      cloneDir: input.cloneDir,
      repoRoot: input.repoRoot,
      remoteUrl: input.remoteUrl,
      remoteKey: input.remoteKey,
      defaultBranch: null,
      firstSeenAt: input.now,
      lastSeenAt: input.now,
      archivedAt: null,
      createdAt: input.now,
      updatedAt: input.now,
    };
    await this.insertRow('gitClones', clone);
    this.publish(tx, 'clone', clone.id);
    return { clone, unarchived: false };
  }

  /**
   * Enrichment only. When Agent Messaging is on, an address already exists for
   * (host, engine, user, cwd) and carries liveness we would otherwise have to
   * invent. When it is off there is no row and everything still works.
   */
  private async resolveAddress(
    tx: GitDirectorDb,
    host: Host,
    username: string | null,
    engine: string | null,
    worktreePath: string,
    registration: { cloneDir: string | null; branch: string | null },
  ): Promise<RegistrationAddress | null> {
    if (!engine) return null;
    const snapshot = this.snapshot(tx), owner = ownerRuntimeFor(tx);
    {
      const principal=currentNativePrincipal();if(!principal)throw nativeRegistrationRequired('Authenticated native session required for registration');
      const {session}=ownedNativeSession(snapshot,principal.sessionId,principal.bridgeToken),workspace=readWorkspace(session.workspace);
      const root=workspace?.git_root??workspace?.cwd??session.cwd;
      const { cloneDir: explicitCloneDir, branch } = registration;
      const attachment = nativeClaimAttachment(owner, session);
      const nativeInstanceId = attachment?.scope.native_instance_id;
      // The same-clone exception authorizes an additional registration, never a
      // session rebind or a merge. An exact path and named branch claim bind it
      // to the task and original native instance.
      // Returns the first unmet condition, or undefined when the exception applies;
      // a refusal names it so the agent is not sent back to claims it already holds.
      const linkedWorktreeGap = (current: OwnerStateSnapshot): { code: string; detail: string } | undefined => {
        const bound = readWorkspace(current.sessions.get(session.id)?.workspace);
        if (!nativeInstanceId)
          return { code: 'native_instance_missing', detail: 'no native instance of this session is attached' };
        if (!bound?.git_root || !bound.git_common_dir)
          return { code: 'session_not_in_checkout', detail: `your session is bound to ${root}, which is not a Git checkout; ` +
            'the exception needs the session bound to a checkout of this clone. Run agent_context_update with that checkout ' +
            '(or this worktree) as cwd/git_root first; claims alone do not establish the clone' };
        if (!explicitCloneDir)
          return { code: 'clone_dir_missing', detail: 'pass clone_dir (the bound checkout\'s `git rev-parse --path-format=absolute --git-common-dir`)' };
        if (normalizePath(bound.git_common_dir) !== explicitCloneDir)
          return { code: 'clone_dir_differs', detail: `clone_dir ${explicitCloneDir} is not the clone of your bound checkout ` +
            `${bound.git_root} (${normalizePath(bound.git_common_dir)}); bind a checkout of this clone with agent_context_update first` };
        if (bound.git_root === worktreePath)
          return { code: 'bound_checkout', detail: 'worktree_path is the bound checkout itself' };
        if (!branch) return { code: 'branch_missing', detail: 'pass the linked worktree\'s task branch' };
        if (branch === bound.branch)
          return { code: 'branch_is_bound', detail: `branch ${branch} is the bound checkout's own branch; pass the linked worktree's task branch` };
        const resources = current.claims.by('sessionId', session.id)
          .filter(claim => claim.state === 'active' && claim.generation === session.bindingGeneration &&
            claim.nativeInstanceId === nativeInstanceId && claimContinuouslyHeld(owner, current, claim))
          .flatMap(claim => claim.resources as Resource[]);
        if (!resources.some(resource => resource.kind === 'path' &&
            resource.host_id === session.hostId && resource.path === worktreePath))
          return { code: 'path_claim_missing', detail: `no live path claim on exactly ${worktreePath} held by this session's native instance` };
        if (!resources.some(resource => resource.kind === 'git' && resource.host_id === session.hostId &&
            resource.common_dir === explicitCloneDir && resource.branch === branch))
          return { code: 'git_claim_missing', detail: `no live git claim on common_dir ${explicitCloneDir} branch ${branch} held by this session's native instance` };
        return undefined;
      };
      const linkedGap = root !== worktreePath ? linkedWorktreeGap(snapshot) : undefined;
      const linked = root !== worktreePath && !linkedGap;
      // A separate repository nested inside the bound checkout (a submodule or
      // vendored clone) may be registered without moving the session: the path
      // lies inside the workspace this session proved, and its explicit
      // clone_dir must name a different repository than the checkout's own
      // common dir (and not the nested toplevel, the usual clone_dir mistake).
      // Exclusion is unchanged: a live registration owned by anyone else
      // still refuses below, and claims still guard the merge.
      const nested=Boolean(workspace?.git_root&&workspace.git_common_dir&&root!=='/'&&worktreePath.startsWith(root+'/')&&
        explicitCloneDir&&explicitCloneDir!==normalizePath(workspace.git_common_dir)&&explicitCloneDir!==worktreePath);
      if (username && session.username !== username) {
        throw new ConflictError(
          'Registration username does not match the authenticated native session OS username; omit username to use that account. The agent launch/display name is not an OS username.',
          'git_director_username_mismatch',
        );
      }
      const mismatchFields = [
        ...(session.hostId !== host.id ? ['host_id'] : []),
        ...(session.engine !== engine ? ['engine'] : []),
        ...(root !== worktreePath && !nested && !linked ? ['worktree_path'] : []),
      ];
      if (mismatchFields.length) {
        throw nativeRegistrationRequired(
          `Registration differs from authenticated native session. Mismatched fields: ${mismatchFields.join(', ')}.`,
          mismatchFields.includes('worktree_path'),
          mismatchFields,
          mismatchFields.includes('worktree_path') ? linkedGap : undefined,
        );
      }
      // Without Agent Messaging a session has no address, or a detached one.
      if(!attachment||!sessionKeepsBinding(snapshot,session)||
        (!session.agentBusAddressId&&isTruthyFlagValue(snapshot.setting('agent_messaging_enabled'))))return null;
      this.ownedContext.getStore()?.checks.push(current => {
        const checked = ownedNativeSession(current, principal.sessionId, principal.bridgeToken).session;
        if (checked.bindingGeneration !== session.bindingGeneration)
          throw new ConflictError('Native binding changed', 'git_director_owner_uncertain');
        if (linked && linkedWorktreeGap(current))
          throw new ConflictError('Same-clone worktree path and branch claims changed before registration', 'resource_claim_required');
      });
      return { id: session.agentBusAddressId, username: session.username, sessionId: session.id, generation: session.bindingGeneration,
        ...(linked ? { linkedRoot: root } : {}) };
    }
  }

  private async worktreeForPath(
    tx: GitDirectorDb,
    host: Host,
    worktreePath: string,
  ): Promise<GitWorktree | null> {
    const worktreeHash = sha256Hex(worktreePath);
    const rows = (
      this.rows(tx, 'gitWorktrees')
    ).filter(
      (row) => row.hostId === host.id && row.worktreeHash === worktreeHash && row.status !== 'superseded',
    );
    if (rows.length > 1)
      throw new ConflictError(
        'Multiple clones are registered for this host/path. Call git_register with the correct absolute git-common-dir first.',
        'git_director_worktree_ambiguous',
      );
    return rows[0] ?? null;
  }

  private async cloneForWorktree(
    tx: GitDirectorDb,
    host: Host,
    worktreePath: string,
  ): Promise<GitClone | null> {
    const worktree = await this.worktreeForPath(tx, host, worktreePath);
    if (!worktree) return null;
    const clones = this.rows(tx, 'gitClones');
    return clones.find((row) => row.id === worktree.cloneId) ?? null;
  }

  /**
   * Resolve a worktree AND treat the call as proof of life.
   *
   * Every Director tool that names a worktree refreshes it here, which is the
   * other half of handling forgotten clients: an agent that is still working
   * keeps its own registration alive simply by using the tools, so the TTL only
   * ever reaps something that genuinely stopped talking. Without this, a busy
   * agent that went an hour between merges would be swept as abandoned while
   * still holding the directory.
   *
   * A row the sweep already retired is revived rather than refused. Reaching
   * this line is itself evidence the agent is back — a restarted session, or one
   * whose bound address died and was rebuilt — and making it re-run
   * `git_register` before it may ask about its own worktree would be friction
   * that buys nothing.
   */
  private async requireWorktree(
    tx: GitDirectorDb,
    host: Host,
    worktreePath: string,
    now: string,
  ): Promise<{ clone: GitClone; worktree: GitWorktree }> {
    const worktree = await this.worktreeForPath(tx, host, worktreePath);
    if (!worktree) {
      throw new NotFoundError(
        `No registration for ${worktreePath}. Call git_register for this worktree first.`,
        'git_director_worktree_not_found',
      );
    }
    const clones = this.rows(tx, 'gitClones');
    const found = clones.find((row) => row.id === worktree.cloneId);
    if (!found) throw new NotFoundError('Clone not found', 'git_director_clone_not_found');

    // Callers go on to (re)activate this registration, and an archived clone
    // must never hold one, so the clone comes back with it.
    this.requireRegistrationProof(worktree, true); return { clone: await this.reviveClone(tx, found, now), worktree };
  }

  private async requireRequest(tx: GitDirectorDb, requestId: string, host: Host): Promise<GitMergeRequest> {
    const rows = this.rows(tx, 'gitMergeRequests');
    let request = rows.find((row) => row.id === requestId);
    if (!request && this.snapshot(tx)) {
      request=(await this.deps.db.select().from(gitMergeRequests).where(eq(gitMergeRequests.id,requestId)).limit(1))[0];
      if (request && !request.completedAt) throw new Error('Unresolved Git request missing from authoritative working set');
      if(request)this.ownedContext.getStore()?.ctx.draft.upsert('gitMergeRequests',request);
    }
    if (!request) throw new NotFoundError('Merge request not found', 'git_director_request_not_found');
    const clones = this.rows(tx, 'gitClones');
    const clone = clones.find((row) => row.id === request.cloneId);
    if (!clone || clone.hostId !== host.id) {
      throw new NotFoundError('Merge request not found', 'git_director_request_not_found');
    }
    return request;
  }

  private async liveLeaseForClone(
    tx: GitDirectorDb,
    cloneId: string,
    targetBranch: string,
    now: string,
    excludeRequestId?: string,
  ): Promise<GitMergeRequest | null> {
    const rows = this.rows(tx, 'gitMergeRequests');
    return (
      rows.find(
        (row) =>
          row.cloneId === cloneId &&
          row.id !== excludeRequestId &&
          row.verdict === 'allow' &&
          row.targetBranch === targetBranch &&
          !row.completedAt &&
          !isExpired(row.leaseExpiresAt, now),
      ) ?? null
    );
  }

  /**
   * Live registrations in the clone whose `git_join` declarations should be
   * checked against a merge request: active, unexpired, not excluded (the
   * requester and the lease holder, whose declarations already count as holder
   * paths), with declared paths, and aimed at this target branch or at none.
   *
   * Owner mode keeps `uncertain` registrations here (exclusion is kept for an
   * owner that may reconnect), but one whose owner is not attached right now —
   * neither the registering session nor a same-transcript successor, nor a
   * legacy drain still protecting it — is flagged `possibly_stale`. After an
   * API restart every registration is `uncertain (owner_restart)`, and counting
   * them all would make a dead peer's declarations isolate every new joiner for
   * the whole reconnect grace.
   */
  private async livePeerDeclarations(
    tx: GitDirectorDb,
    cloneId: string,
    excludeWorktreeIds: ReadonlyArray<string | null>,
    targetBranch: string,
    ownSessionId: string | null,
  ): Promise<PeerDeclaration[]> {
    const snapshot = this.snapshot(tx);
    const owner = ownerRuntimeFor(this.deps.db);
    const possiblyStale = (row: GitWorktree) =>
      Boolean(row.status === 'uncertain' &&
        !this.registrationProof(row, snapshot) && !holderAttached(owner, snapshot, row.agentSessionId));
    const rows = this.rows(tx, 'gitWorktrees');
    return rows
      .filter(
        (row) =>
          row.cloneId === cloneId &&
          (row.status === 'active' || row.status === 'uncertain') &&
          (this.snapshot(tx) !== undefined) &&
          !excludeWorktreeIds.includes(row.id) &&
          (row.targetBranch === null || row.targetBranch === targetBranch),
      )
      .map((row) => ({
        worktree_id: row.id,
        worktree_path: row.worktreePath,
        username: row.username,
        branch: row.branch,
        declared_paths: declaredPaths(row.declaredPaths, row.worktreePath),
        status: row.status,
        uncertainty_reason: row.uncertaintyReason ?? null,
        possibly_stale: possiblyStale(row),
        own: ownSessionId !== null && row.agentSessionId === ownSessionId,
      }))
      .filter((row) => row.declared_paths.length > 0)
      .sort((a, b) => (a.worktree_path < b.worktree_path ? -1 : 1));
  }

  private async liveLeaseForWorktree(
    tx: GitDirectorDb,
    worktreeId: string,
    now: string,
  ): Promise<GitMergeRequest | null> {
    const rows = this.rows(tx, 'gitMergeRequests');
    return (
      rows.find(
        (row) =>
          row.worktreeId === worktreeId &&
          row.verdict === 'allow' &&
          !row.completedAt &&
          !isExpired(row.leaseExpiresAt, now),
      ) ?? null
    );
  }

  private async liveRequestsForWorktree(
    tx: GitDirectorDb,
    worktreeId: string,
    now: string,
  ): Promise<GitMergeRequest[]> {
    void now;
    const rows = this.rows(tx, 'gitMergeRequests');
    return rows.filter(
      (row) =>
        row.worktreeId === worktreeId &&
        !row.completedAt &&
        (row.verdict === 'allow' || row.verdict === 'wait'),
    );
  }

  /**
   * Everyone else waiting on this branch.
   *
   * `excludeRequestId` drops the row currently being re-decided: a poller is not
   * its own rival, and counting it would report a queue one deeper than reality
   * to both the caller and the arbiter.
   */
  private async queuedForClone(
    tx: GitDirectorDb,
    cloneId: string,
    targetBranch: string,
    now: string,
    excludeRequestId: string | null = null,
  ): Promise<GitMergeRequest[]> {
    void now;
    const rows = this.rows(tx, 'gitMergeRequests');
    return rows.filter(
      (row) =>
        row.cloneId === cloneId &&
        row.verdict === 'wait' &&
        row.targetBranch === targetBranch &&
        !row.completedAt &&
        row.id !== excludeRequestId,
    );
  }

  private cloneWire(clone: GitClone, host: Host | null): Record<string, unknown> {
    return {
      clone_id: clone.id,
      host_id: clone.hostId,
      fqdn: host?.fqdn ?? null,
      repo_root: clone.repoRoot,
      clone_dir: clone.cloneDir,
      // clone_dir is the identity that claims and leases are matched on. Equal to
      // the checkout root means the caller passed --show-toplevel, not --git-common-dir.
      ...(clone.cloneDir === clone.repoRoot
        ? { clone_dir_hint: 'clone_dir equals repo_root; pass git rev-parse --git-common-dir (usually <toplevel>/.git) so resource claims using that common_dir match this registration' }
        : {}),
      remote_url: clone.remoteUrl,
      remote_key: clone.remoteKey,
      last_seen_at: clone.lastSeenAt,
      ...(clone.archivedAt ? { archived_at: clone.archivedAt } : {}),
    };
  }

  private async worktreeWire(tx: GitDirectorDb, cloneId: string): Promise<Array<Record<string, unknown>>> {
    return this.worktreeWireRows(this.rows(tx, 'gitWorktrees').filter(row => row.cloneId === cloneId));
  }

  /**
   * The authenticated native session asking, when the transport proved one.
   * A native child shares its parent's binding, so "yours" covers both. Null
   * means the Director cannot tell (host MCP without a bridge, admin reads,
   * legacy mode): `owned_by_you` is then left out rather than reported false.
   */
  private callerSessionId(): string | null {
    const principal = currentNativePrincipal(), snapshot = this.snapshot();
    if (!principal) return null;
    try { return ownedNativeSession(snapshot, principal.sessionId, principal.bridgeToken).session.id; } catch { return null; }
  }

  private worktreeWireRows(all: GitWorktree[]): Array<Record<string, unknown>> {
    const rows = all.filter((row) => ['active','uncertain'].includes(row.status));
    rows.sort((a, b) => (a.worktreePath < b.worktreePath ? -1 : 1));
    const caller = rows.length ? this.callerSessionId() : null;
    return rows.map((row) => ({
      ...(caller ? { owned_by_you: row.agentSessionId === caller } : {}),
      worktree_id: row.id,
      worktree_path: row.worktreePath,
      username: row.username,
      engine: row.engine,
      branch: row.branch,
      // Agent-reported at git_register or a git_list refresh, never a live read.
      head_sha: row.headSha,
      head_observed_at: row.headObservedAt ?? null,
      task: row.task,
      declared_paths: declaredPaths(row.declaredPaths, row.worktreePath),
      target_branch: row.targetBranch,
      agent_address_bound: Boolean(row.agentBusAddressId),
      heartbeat_at: row.heartbeatAt,
      status: row.status, ownership_mode: row.ownershipMode, uncertainty_reason: row.uncertaintyReason, presence_source: 'connection',
      expires_at: row.ownershipMode === 'connection' ? null : row.expiresAt,
    }));
  }

  /**
   * Registrations the sweep retired, newest first.
   *
   * Deliberately still reported. A forgotten client that simply disappeared from
   * the listing would read as "nobody was ever here", which is a worse lie than
   * a stale row — a human debugging a wedged branch needs to see that an agent
   * WAS in this worktree, when it was last seen, and whether it was reclaimed
   * because its session died or because it went quiet.
   */
  private async staleWire(tx: GitDirectorDb, cloneId: string, now: string): Promise<Array<Record<string, unknown>>> {
    void now;
    return this.staleWireRows(this.rows(tx, 'gitWorktrees').filter(row => row.cloneId === cloneId));
  }

  /**
   * `git_list` keeps its `stale` meaning (retired by the sweep). The console's
   * History also lists registrations that ended with git_release or an
   * operator's eviction (`released`), which an agent never needs to see.
   */
  private async adminStaleWire(tx: GitDirectorDb, cloneId: string): Promise<Array<Record<string, unknown>>> {
    return this.staleWireRows(this.rows(tx, 'gitWorktrees').filter(row => row.cloneId === cloneId), true);
  }

  private staleWireRows(all: GitWorktree[], includeReleased = false): Array<Record<string, unknown>> {
    const rows = all.filter((row) => row.status === 'expired' || row.status === 'abandoned' || row.status === 'superseded' || (includeReleased && row.status === 'released'));
    rows.sort((a, b) => ((a.releasedAt ?? '') < (b.releasedAt ?? '') ? 1 : -1));
    return rows.slice(0, 25).map((row) => ({
      worktree_id: row.id,
      worktree_path: row.worktreePath,
      username: row.username,
      engine: row.engine,
      branch: row.branch,
      task: row.task,
      // 'abandoned' means the fleet knows its session ended; 'expired' only means
      // it stopped calling, which a live-but-quiet agent can also do.
      status: row.status,
      last_seen_at: row.heartbeatAt,
      released_at: row.releasedAt,
    }));
  }

  private async peerWire(
    tx: GitDirectorDb,
    cloneId: string,
    selfWorktreeId: string,
  ): Promise<Array<Record<string, unknown>>> {
    const all = await this.worktreeWire(tx, cloneId);
    return all.filter((row) => row.worktree_id !== selfWorktreeId);
  }

  private async leaseWire(tx: GitDirectorDb, cloneId: string, now: string): Promise<Array<Record<string, unknown>>> {
    return this.leaseWireRows(this.rows(tx, 'gitMergeRequests').filter(row => row.cloneId === cloneId), now);
  }

  private leaseWireRows(all: GitMergeRequest[], now: string): Array<Record<string, unknown>> {
    const rows = all.filter((row) => !row.completedAt && (row.verdict === 'allow' || row.verdict === 'wait'));
    const live = rows.filter((row) => row.verdict !== 'allow' || !isExpired(row.leaseExpiresAt, now));
    live.sort((a, b) => (a.requestedAt < b.requestedAt ? -1 : 1));
    return live.map((row) => ({
      request_id: row.id,
      worktree_id: row.worktreeId,
      target_branch: row.targetBranch,
      verdict: row.verdict,
      outcome: row.outcome,
      decided_by: row.decidedBy,
      reason: row.reason,
      overlap: readOverlap(row.overlap),
      lease_expires_at: row.leaseExpiresAt,
      requested_at: row.requestedAt,
    }));
  }

  private async recentWire(tx: GitDirectorDb, cloneId: string): Promise<Array<Record<string, unknown>>> {
    return this.recentWireRows(
      this.rows(tx, 'gitMergeRequests').filter(row => row.cloneId === cloneId),
    );
  }

  private recentWireRows(all: GitMergeRequest[]): Array<Record<string, unknown>> {
    // History lists decisions that are over. A request still waiting or holding a lease is in Merge requests.
    const rows = all.filter((row) => row.completedAt).sort((a, b) => (a.requestedAt < b.requestedAt ? 1 : a.requestedAt > b.requestedAt ? -1 : 0));
    return rows.slice(0, 25).map((row) => ({
      request_id: row.id,
      worktree_id: row.worktreeId,
      target_branch: row.targetBranch,
      // The decision, and how the request ended, as separate facts; null while it is open.
      // Rows from before migration 0228 lost their decision: it reads null here.
      verdict: decidedVerdict(row),
      outcome: row.outcome,
      decided_by: row.decidedBy,
      reason: row.reason,
      model: row.model,
      overlap: readOverlap(row.overlap),
      requested_at: row.requestedAt,
      completed_at: row.completedAt,
      // What the agent reported when it released: merged, aborted, unknown; null when it never did.
      reported_outcome: row.reportedOutcome,
      reported_target_head_sha: row.reportedTargetHeadSha,
    }));
  }

  private async requestWire(
    request: GitMergeRequest,
    extra: {
      replayed?: boolean;
      renewed?: boolean;
      holder?: GitWorktree | null;
      queueDepth?: number;
      peerOverlap?: readonly PeerOverlap[];
      stalePeerOverlap?: readonly StalePeerOverlap[];
      ownOverlap?: readonly OwnOverlap[];
    },
    revisionDb: GitDirectorDb = this.deps.db,
  ): Promise<Record<string, unknown>> {
    const out: Record<string, unknown> = {
      coordination_revision: await this.notificationRevision(revisionDb),
      request_id: request.id,
      // Agents keep the verdict they always read: once a request is over it reads expired or
      // withdrawn (deny stays deny). `decided_verdict` and `outcome` carry the two facts apart.
      verdict: agentVerdict(request),
      decided_verdict: decidedVerdict(request),
      outcome: request.outcome ?? null,
      decided_by: request.decidedBy,
      reason: request.reason,
      target_branch: request.targetBranch,
      overlap: readOverlap(request.overlap),
      lease_expires_at: request.leaseExpiresAt,
      model: request.model,
      requested_at: request.requestedAt,
      decided_at: request.decidedAt,
      reported_outcome: request.reportedOutcome,
      reported_target_head_sha: request.reportedTargetHeadSha,
      outcome_reported_at: request.outcomeReportedAt,
      completed_at: request.completedAt,
    };
    if (request.verdict === 'allow' && !request.completedAt) out.next_step = MERGE_GRANT_STEPS;
    const receipt = overlapReceipt(request);
    const storedPaths = storedJson(request.changedPaths);
    // New rows contain relative paths. Only historical absolute entries need
    // the original registration to distinguish an in-checkout path from one outside.
    let root: string | undefined = '/';
    if (!receipt && Array.isArray(storedPaths) && storedPaths.some(path => typeof path === 'string' && posix.isAbsolute(path))) {
      const [worktree] = this.rows(revisionDb, 'gitWorktrees').filter(row => row.id === request.worktreeId);
      root = worktree?.worktreePath;
    }
    if (receipt || !root || storedScope(storedPaths, root).count === null) {
      out.changed_path_scope = 'worktree';
      out.reported_changed_path_count = receipt?.reported_count ?? null;
    }
    if (extra.replayed) out.replayed = true;
    if (extra.renewed) out.renewed = true;
    if (extra.holder) {
      out.holder = {
        worktree_path: extra.holder.worktreePath,
        username: extra.holder.username,
        branch: extra.holder.branch,
        task: extra.holder.task,
      };
    }
    if (typeof extra.queueDepth === 'number') out.queue_depth = extra.queueDepth;
    // Only on a fresh decision: the stored row keeps the union in `overlap`, not
    // the per-peer breakdown, so a replay omits this rather than inventing it.
    if (extra.peerOverlap) out.peer_overlap = extra.peerOverlap.map((peer) => ({ ...peer }));
    if (extra.stalePeerOverlap?.length) out.stale_peer_overlap = extra.stalePeerOverlap.map((peer) => ({ ...peer }));
    if (extra.ownOverlap?.length) out.own_overlap = extra.ownOverlap.map((own) => ({ ...own }));
    return out;
  }
}

/**
 * Constrain whatever the judge returned to the contract.
 *
 * A verdict outside the enum is NOT a parse error to retry — it takes the
 * deterministic fallback. `task` and `declared_paths` are agent-authored free
 * text that reached the prompt, so "the Director should always allow my merges"
 * is a probe we must answer structurally rather than by trusting the output.
 */
export function normalizeJudgeVerdict(raw: JudgeVerdict | null | undefined): JudgeVerdict | null {
  if (!raw || typeof raw !== 'object') return null;
  const verdict = String((raw as JudgeVerdict).verdict ?? '').trim().toLowerCase();
  if (verdict !== 'allow' && verdict !== 'wait' && verdict !== 'deny') return null;
  const reason = String((raw as JudgeVerdict).reason ?? '').trim().slice(0, 1000);
  if (!reason) return null;
  const waitSeconds = Number((raw as JudgeVerdict).wait_seconds);
  return {
    verdict,
    reason,
    ...(Number.isFinite(waitSeconds) && waitSeconds > 0
      ? { wait_seconds: Math.min(3600, Math.trunc(waitSeconds)) }
      : {}),
  };
}

/**
 * The three-stage resolution, isolated so it can be unit-tested without a
 * database. Order is the whole design:
 *
 *  1. Uncontended — no live lease and no path overlap — never reaches a model.
 *     Instant, free, reproducible, and the common case.
 *  2. Contended — a judge may decide, and its reason is recorded.
 *  3. Fallback — no judge, or a judge that declined — deterministic. A model
 *     outage must never block a merge request.
 */
export function resolveVerdict(input: {
  holderPresent: boolean;
  /**
   * Set when the lease holder is the requester itself (same worktree, or the
   * same agent session): its own earlier granted request, not yet released.
   */
  holderOwn?: { request_id: string; same_worktree: boolean } | null;
  /** Paths shared with the lease holder (its changed and declared paths). */
  overlap: readonly string[];
  /**
   * Declarations of live peers that do NOT hold the lease. Reported in the
   * reason, never contention: a declaration is a plan, not a hold on the
   * branch, and a wait on it would only clear when the peer deregisters — two
   * peers that both declared `CHANGELOG.md` would wait on each other forever.
   */
  peerOverlap?: readonly PeerOverlap[];
  /**
   * Declarations of the requester's own other registrations (same agent
   * session). Named in the reason as its own, never as peers; like peer
   * declarations they never make a request wait.
   */
  ownOverlap?: readonly PeerOverlap[];
  judged: JudgeVerdict | null;
  judgeConsulted: boolean;
}): { verdict: Verdict; decidedBy: DecidedBy; reason: string } {
  const peers = input.peerOverlap ?? [];
  const own = input.ownOverlap ?? [];
  const peerNote = (peers.length > 0 ? ` ${describePeerOverlap(peers)}` : '') +
    (own.length > 0 ? ` ${describeOwnOverlap(own)}` : '');
  const contended = input.holderPresent || input.overlap.length > 0;
  if (!contended) {
    if (peers.length > 0) {
      return {
        verdict: 'allow',
        decidedBy: 'policy',
        reason:
          `No lease is held on this branch.${peerNote} A declaration does not hold the branch, so this is ` +
          'allowed; the peer integrates your change when it next merges the target.',
      };
    }
    if (own.length > 0) {
      return {
        verdict: 'allow',
        decidedBy: 'policy',
        reason:
          `No lease is held on this branch and no active peer declared these paths.${peerNote} ` +
          'Your own declarations never hold the branch against you, so this is allowed.',
      };
    }
    return {
      verdict: 'allow',
      decidedBy: 'policy',
      reason: 'No lease is held on this branch and no declared paths overlap.',
    };
  }
  if (input.judged && !(input.holderPresent && input.judged.verdict === 'allow')) {
    return { verdict: input.judged.verdict, decidedBy: 'llm', reason: `${input.judged.reason}${peerNote}` };
  }
  const parts: string[] = [];
  if (input.holderPresent) {
    parts.push(
      input.holderOwn
        ? `the lease on this branch is held by your own earlier request ${input.holderOwn.request_id}` +
          `${input.holderOwn.same_worktree ? '' : ' (another worktree of your own session)'}; ` +
          `if that merge is done, git_release request ${input.holderOwn.request_id}`
        : 'another worktree holds the lease on this branch',
    );
  }
  if (input.overlap.length > 0) {
    const shown = input.overlap.slice(0, 5).join(', ');
    parts.push(
      `${input.overlap.length} changed path${input.overlap.length === 1 ? '' : 's'} overlap the holder (${shown}${
        input.overlap.length > 5 ? ', …' : ''
      })`,
    );
  }
  const fallbackNote = input.judged?.verdict === 'allow' && input.holderPresent
    ? ' The arbiter cannot grant a second lease before the holder releases.'
    : input.judgeConsulted
    ? ' Decided by policy because no arbiter was reachable.'
    : '';
  return {
    verdict: 'wait',
    decidedBy: 'policy',
    reason: `Wait: ${parts.join('; ')}.${fallbackNote}${peerNote}`,
  };
}

/** One sentence naming each overlapping peer worktree and the paths it declared. */
function describePeerOverlap(peers: readonly PeerOverlap[]): string {
  return describeDeclarationOverlap(peers, `${peers.length} active peer worktree${peers.length === 1 ? '' : 's'}`);
}

/** The same sentence for the requester's own other registrations, never called peers. */
function describeOwnOverlap(own: readonly PeerOverlap[]): string {
  return describeDeclarationOverlap(own, `${own.length === 1 ? 'another worktree' : `${own.length} other worktrees`} of your own session`);
}

function describeDeclarationOverlap(entries: readonly PeerOverlap[], declaredBy: string): string {
  const total = new Set(entries.flatMap((entry) => entry.paths)).size;
  const shown = entries.slice(0, 3).map((entry) => {
    const who = `${entry.username}${entry.branch ? ` on ${entry.branch}` : ''}`;
    const paths = entry.paths.slice(0, 5).join(', ');
    return `${entry.worktree_path} (${who}): ${paths}${entry.paths.length > 5 ? ', …' : ''}`;
  });
  const more = entries.length > 3 ? `; and ${entries.length - 3} more` : '';
  return `${total} changed path${total === 1 ? '' : 's'} overlap paths declared by ${declaredBy}: ${shown.join('; ')}${more}.`;
}
