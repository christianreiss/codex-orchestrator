import { ownerRuntimeFor } from '../../control-plane/state/runtime.js';
import { claimContinuouslyHeld } from '../../control-plane/state/resource-claims.js';
import { coordinationPresent } from '../../control-plane/state/coordination.js';
import type { OwnerStateSnapshot } from '../../control-plane/state/store.js';
import { eq, inArray } from 'drizzle-orm';
import { posix } from 'node:path';
import {
  agentBusAddresses,
  agentResourceClaims,
  agentSessions,
  versions,
  type GitClone,
  type GitWorktree,
} from '../../db/schema.js';
import { ConflictError } from '../../http/errors.js';
import type { AgentMessagingDb } from '../agent-messaging/types.js';
import { overlaps, type Resource } from './model.js';
import { CLAIM_RECOVERY_GUIDANCE } from './recovery-guidance.js';

/** Same ordering as scope transactions: bus gate before clone/worktree rows. */
export async function lockClaimGate(tx: AgentMessagingDb) {
  const owner=ownerRuntimeFor(tx);if(owner){owner.assertOwner();return;}
  await tx
    .select({ version: versions.version })
    .from(versions)
    .where(eq(versions.name, 'agent_messaging_enabled'))
    .limit(1)
    .for('update');
}

/** Launch name and agent address of each claim owner session; nothing else. */
async function claimOwners(tx: AgentMessagingDb, snapshot: OwnerStateSnapshot | undefined, sessionIds: string[]) {
  const ids = [...new Set(sessionIds)];
  const owners = new Map<string, { name: string | null; address: string | null }>();
  if (snapshot) {
    for (const id of ids) {
      const session = snapshot.sessions.get(id);
      const address = session?.agentBusAddressId ? snapshot.addresses.get(session.agentBusAddressId) : undefined;
      owners.set(id, { name: session?.launchName ?? null, address: address?.address ?? null });
    }
    return owners;
  }
  const sessions = ids.length ? await tx.select({ id: agentSessions.id, launchName: agentSessions.launchName,
    agentBusAddressId: agentSessions.agentBusAddressId }).from(agentSessions).where(inArray(agentSessions.id, ids)) : [];
  const addressIds = sessions.flatMap((s) => (s.agentBusAddressId ? [s.agentBusAddressId] : []));
  const addresses = addressIds.length ? await tx.select({ id: agentBusAddresses.id, address: agentBusAddresses.address })
    .from(agentBusAddresses).where(inArray(agentBusAddresses.id, addressIds)) : [];
  for (const s of sessions)
    owners.set(s.id, { name: s.launchName ?? null, address: addresses.find((a) => a.id === s.agentBusAddressId)?.address ?? null });
  return owners;
}

/** What a merge touches: its target branch and every changed path (none means the whole worktree). */
function mutationResources(clone: GitClone, worktree: GitWorktree, branch: string, paths: string[]): Resource[] {
  return [
    { kind: 'git', host_id: clone.hostId, common_dir: clone.cloneDir, branch },
    ...(paths.length ? paths : ['.']).map((path) => ({
      kind: 'path' as const,
      host_id: clone.hostId,
      path: posix.resolve(worktree.worktreePath, path),
    })),
  ];
}

const HELD_STATES = ['active', 'uncertain'];
/** The held claims that overlap a merge; no other claim can change its decision. */
export function claimsTouchingMerge<T extends { state: string; resources: unknown }>(
  claims: readonly T[],
  clone: GitClone,
  worktree: GitWorktree,
  branch: string,
  paths: string[],
): T[] {
  const resources = mutationResources(clone, worktree, branch, paths);
  return claims.filter(
    (claim) => HELD_STATES.includes(claim.state) &&
      (claim.resources as Resource[]).some((a) => resources.some((b) => overlaps(a, b))),
  );
}

export async function guardGitMutation(
  tx: AgentMessagingDb,
  clone: GitClone,
  worktree: GitWorktree,
  branch: string,
  paths: string[],
  composed?: OwnerStateSnapshot,
) {
  const owner=ownerRuntimeFor(tx),snapshot=owner?(composed??owner.state.snapshot()):undefined;
  owner?.assertOwner();
  const flag=snapshot?snapshot.settings.get('agent_coordination_enabled'):(await tx.select().from(versions).where(eq(versions.name,'agent_coordination_enabled')))[0];
  const held = snapshot?snapshot.claims.all().filter(row=>HELD_STATES.includes(row.state)):await tx
    .select()
    .from(agentResourceClaims)
    .where(inArray(agentResourceClaims.state, HELD_STATES));
  if (flag?.version !== '1' && held.length === 0 && !worktree.agentSessionId) return;
  const sessions = worktree.agentBusAddressId
    ? snapshot?snapshot.sessions.by('agentBusAddressId',worktree.agentBusAddressId):await tx
        .select()
        .from(agentSessions)
        .where(eq(agentSessions.agentBusAddressId, worktree.agentBusAddressId))
    : [];
  const session = sessions.find(
    (s) =>
      !s.endedAt && (!owner || coordinationPresent(owner,s)) && (!worktree.agentSessionId || s.id === worktree.agentSessionId && s.bindingGeneration === worktree.agentBindingGeneration) && (s.adapterCapabilities as Record<string, unknown> | null)?.scope_protocol_version === 1,
  );
  const remoteBinding = sessions.find((s) => s.id === worktree.agentSessionId && s.hostId !== clone.hostId);
  if (remoteBinding && !session)
    throw new ConflictError('Registered session binding is no longer live; re-register from the current managed launch', 'git_remote_binding_stale');
  const resources = mutationResources(clone, worktree, branch, paths);
  const liveClaim=(claim: typeof held[number])=>owner&&snapshot?claimContinuouslyHeld(owner,snapshot,claim):Date.parse(claim.expiresAt)>Date.now();
  const conflicts = claimsTouchingMerge(held, clone, worktree, branch, paths).filter(
    (c) =>
      !session ||
      c.sessionId !== session.id ||
      c.generation !== session.bindingGeneration ||
      c.state === 'uncertain' ||
      !liveClaim(c),
  );
  // Without a live protocol-1 session the guard cannot attribute any claim, so
  // the requester's own live claims count against it. Still block (an unbound
  // registration must never pass a foreign reservation), but name the binding
  // as the actionable condition. Only the message reaches MCP callers.
  if (conflicts.length && !session && conflicts.every((c) => c.state === 'active' && liveClaim(c)))
    throw new ConflictError(
      (worktree.agentBusAddressId
        ? 'This worktree registration is bound to an agent session that is no longer live (or lacks scope protocol 1)'
        : 'This worktree registration is not bound to a live agent session (agent_address_bound=false)') +
        ', so the overlapping resource claims cannot be attributed to you. Re-register this worktree_path with ' +
        'git_register passing username, engine and the current head_sha (run agent_context_update with this ' +
        'worktree as cwd/git_root first if your session started elsewhere), confirm agent_address_bound=true, then ' +
        'retry the same client_request_id. If it stays blocked after binding, the claims belong to another owner.',
      'resource_claim_conflict',
      {
        claim_ids: conflicts.map((c) => c.id),
        reason: worktree.agentBusAddressId ? 'registration_session_unavailable' : 'registration_unbound',
        agent_address_bound: Boolean(worktree.agentBusAddressId),
      },
    );
  if (conflicts.length) {
    // Name each owner the same way a waiting acquire does (owner_name/owner_address),
    // so the caller can coordinate without guessing who holds the claim.
    const owners = await claimOwners(tx, snapshot, conflicts.map((c) => c.sessionId));
    throw new ConflictError(
      'Resources are reserved or uncertain; coordinate with owners before merging: ' +
        conflicts.map((c) => {
          const who = owners.get(c.sessionId);
          return `${c.id} owner=${who?.name ?? 'unknown'}${who?.address ? ` (${who.address})` : ''} session=${c.sessionId} state=${c.state} purpose=${c.purpose}`;
        }).join('; ') +
        '.' + CLAIM_RECOVERY_GUIDANCE,
      'resource_claim_conflict',
      { claim_ids: conflicts.map((c) => c.id), blockers: conflicts.map((c) => ({
        id: c.id, session_id: c.sessionId, state: c.state, uncertainty_reason: c.uncertaintyReason ?? null, purpose: c.purpose, resources: c.resources,
        owner_name: owners.get(c.sessionId)?.name ?? null, owner_address: owners.get(c.sessionId)?.address ?? null,
      })), recovery_path: '/admin/agent-messaging/scopes/resolve',
      // Connection-loss claims release themselves once their owner stays offline;
      // only an outcome the owner reported as unknown needs an operator.
      operator_required: conflicts.some((c) => c.state === 'uncertain' && c.uncertaintyReason === 'reported_unknown') },
    );
  }
  if (session && (flag?.version === '1' || session.hostId !== clone.hostId)) {
    const own = held
      .filter(
        (c) =>
          c.sessionId === session.id &&
          c.generation === session.bindingGeneration &&
          c.state === 'active' &&
          liveClaim(c),
      )
      .flatMap((c) => c.resources as Resource[]);
    const isCovered = (r: Resource) =>
      own.some((a) => {
        if (!overlaps(a, r)) return false;
        if (a.kind === 'path' && r.kind === 'path')
          return r.path === a.path || r.path.startsWith(a.path === '/' ? '/' : a.path + '/');
        return true;
      });
    const missing = resources.filter((r) => !isCovered(r));
    if (missing.length) {
      const git = missing.find((r) => r.kind === 'git');
      const paths = missing.filter((r) => r.kind === 'path');
      const examples = paths.slice(0, 3).map((r) => r.path);
      throw new ConflictError(
        'Acquire live path and target-branch claims before requesting this merge. Missing: ' +
          [git?.kind === 'git' ? `git common_dir=${git.common_dir} branch=${git.branch}` : null,
            paths.length ? `${paths.length} path claim(s), e.g. ${examples.join(', ')}` : null]
            .filter(Boolean).join('; ') +
          (paths.length ? `. One path ${worktree.worktreePath} claim (or a parent directory) covers all changed paths` : '') +
          `. The git claim must use this registration's clone_dir (${clone.cloneDir}); if your claim names the real ` +
          '`git rev-parse --git-common-dir` (usually <toplevel>/.git), re-register the worktree with that clone_dir.',
        'resource_claim_required',
        { missing: missing.slice(0, 4), missing_total: missing.length, missing_path_count: paths.length,
          missing_omitted: Math.max(0, missing.length - 4), covering_path: worktree.worktreePath, registered_clone_dir: clone.cloneDir },
      );
    }
  }
}
