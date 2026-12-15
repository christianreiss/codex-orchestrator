/**
 * Fenced, time-limited card leases kept alive by a live connection (design D5).
 *
 * - At most one active lease per card (`released_at` NULL). The owner runs one
 *   command at a time, so the check in the command is exact.
 * - A lease proof is { lease_id, generation }. `board_cards.lease_generation`
 *   rises with every acquire and takeover and is never reset, so an old proof
 *   never matches a later lease, even when the card revision did not move.
 * - When a lease counts as live:
 *     an agent lease bound to a native instance: while that instance is
 *       attached, and after it detached until `expires_at` (the presence
 *       tracker stamps `disconnected_at` and extends `expires_at` by the
 *       board's grace); until the tracker has stamped it, it stays live;
 *     every other lease: until `expires_at`, extended by renewal.
 * - Expiry is staged by an owner deadline (control-plane/state/board-leases.ts),
 *   never by a read. A proof of a lapsed lease answers `claim_expired`.
 * - Renewal writes no event and does not change the card revision.
 * - The console and Chatty use a short lease: acquire, change and release in
 *   one command, refused with `claim_busy` while someone else holds the card.
 * - Released leases leave owner memory; the decision between `claim_expired`
 *   and `claim_invalid` comes from the card's generation, the same before and
 *   after a restart.
 */
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { boardLeases } from '../../db/schema.js';
import type { Row } from '../../control-plane/state/catalog.js';
import type { OwnerRuntime } from '../../control-plane/state/runtime.js';
import { ownerPresence } from '../../control-plane/presence.js';
import { normalizeProjectBoardRole, PROJECT_BOARD_ROLES } from '../project-board-roles.js';
import { BoardError, fieldError, forbidden, validation } from './errors.js';
import { stageBoardEvent } from './feed.js';
import {
  stageColdInsert,
  stageInsert,
  stageUpdate,
  type BoardCommand,
  type BoardRow,
  type BoardStateView,
  type CardRow,
  type LeaseRow,
} from './model.js';
import { LEASE, LIMITS, type ReleaseReason } from './constants.js';
import { canClaim, canTakeOverDetachedLease, canTakeOverLiveLease } from './permissions.js';
import { cardAccess } from './access.js';

export interface LeaseProof {
  lease_id: string;
  generation: number;
}

export function parseProof(raw: unknown): LeaseProof | null {
  if (raw === undefined || raw === null) return null;
  const value = raw as { lease_id?: unknown; generation?: unknown };
  if (
    typeof raw !== 'object' ||
    typeof value.lease_id !== 'string' ||
    typeof value.generation !== 'number' ||
    !Number.isSafeInteger(value.generation)
  )
    throw validation([
      fieldError('lease', 'format', 'A lease proof is { lease_id, generation } as returned by board_claim_acquire.'),
    ]);
  return { lease_id: value.lease_id, generation: value.generation };
}

export function leasePolicy(board: Pick<BoardRow, 'leaseTtlSeconds' | 'disconnectGraceSeconds'>) {
  return {
    ttl: board.leaseTtlSeconds ?? LEASE.defaultTtl,
    grace: board.disconnectGraceSeconds ?? LEASE.defaultGrace,
  };
}

function ttlSeconds(board: BoardRow, raw: unknown): number {
  if (raw === undefined || raw === null) return leasePolicy(board).ttl;
  if (typeof raw !== 'number' || !Number.isFinite(raw))
    throw validation([fieldError('ttl_seconds', 'format', 'ttl_seconds is a number of seconds.')]);
  if (raw < LEASE.minTtl)
    throw validation([fieldError('ttl_seconds', 'min', `ttl_seconds must be at least ${LEASE.minTtl}.`)]);
  return Math.min(Math.floor(raw), LEASE.maxTtl);
}

const iso = (ms: number) => new Date(ms).toISOString();

export function activeLease(view: BoardStateView, cardId: string): LeaseRow | undefined {
  return view
    .table('boardLeases')
    .by('cardId', cardId)
    .find((lease) => !lease.releasedAt);
}

/** Bound to a proven native instance of an agent session. */
export const leaseBound = (lease: LeaseRow) =>
  Boolean(lease.sessionId && lease.bindingGeneration !== null && lease.nativeInstanceId);

export function leaseAttached(runtime: OwnerRuntime, lease: LeaseRow): boolean {
  if (!leaseBound(lease)) return false;
  return ownerPresence(runtime)
    .session(lease.sessionId!, lease.bindingGeneration!, 'session')
    .some((attachment) => attachment.scope.native_instance_id === lease.nativeInstanceId);
}

export function leaseLive(runtime: OwnerRuntime, lease: LeaseRow, nowMs: number): boolean {
  if (lease.releasedAt) return false;
  if (leaseBound(lease) && !lease.disconnectedAt) return true;
  return Date.parse(lease.expiresAt) > nowMs;
}

export interface LeaseView {
  lease_id: string;
  card_id: string;
  generation: number;
  holder_id: string;
  channel: string;
  role: string | null;
  connection_bound: boolean;
  connected: boolean;
  disconnected_at: string | null;
  acquired_at: string;
  renewed_at: string | null;
  expires_at: string;
  server_time: string;
}

export function leaseView(runtime: OwnerRuntime, lease: LeaseRow, nowMs: number, includeProof = true): LeaseView {
  const view: LeaseView = {
    lease_id: includeProof ? lease.id : '',
    card_id: lease.cardId,
    generation: lease.generation,
    holder_id: lease.holderId,
    channel: lease.channel,
    role: lease.role,
    connection_bound: leaseBound(lease),
    connected: leaseAttached(runtime, lease),
    disconnected_at: lease.disconnectedAt,
    acquired_at: lease.acquiredAt,
    renewed_at: lease.renewedAt,
    expires_at: lease.expiresAt,
    server_time: iso(nowMs),
  };
  if (!includeProof) delete (view as Partial<LeaseView>).lease_id;
  return view;
}

export function busy(command: BoardCommand, lease: LeaseRow): BoardError {
  const bound = leaseBound(lease) && !lease.disconnectedAt;
  const retryAfter = bound ? undefined : Math.max(1, Math.ceil((Date.parse(lease.expiresAt) - command.nowMs) / 1000));
  const mine = lease.holderId === command.actor.principalId;
  return new BoardError(
    'claim_busy',
    mine ? 'You already hold the lease on this card; use its proof.' : 'Someone else holds the lease on this card.',
    {
      ids: [lease.cardId],
      retryable: true,
      ...(retryAfter !== undefined ? { retryAfter } : {}),
      details: {
        claim: leaseView(command.runtime, lease, command.nowMs, mine),
        next_step: mine
          ? 'Use the lease_id and generation shown here.'
          : bound
            ? 'Wait for the holder to release it, ask them, or have a manager take it over.'
            : 'Retry after retry_after seconds, or have a manager take it over.',
      },
    },
  );
}

/** Ends a lease: it leaves owner memory and SQL keeps it as history. */
export function endLease(command: BoardCommand, lease: LeaseRow, reason: ReleaseReason, at = command.now): void {
  command.ctx.draft.remove('boardLeases', lease.id);
  command.ctx.write(async (tx) => {
    await tx
      .update(boardLeases)
      .set({ releasedAt: at, releaseReason: reason, releasedById: command.actor.principalId })
      .where(eq(boardLeases.id, lease.id));
  });
}

/** An active lease that is no longer live is ended as expired, here, before anyone builds on it. */
function lapsed(command: BoardCommand, lease: LeaseRow, board: BoardRow): void {
  endLease(command, lease, 'expired', lease.expiresAt);
  stageBoardEvent(command, {
    projectId: board.projectId,
    type: 'claim.expired',
    cardId: lease.cardId,
    entityType: 'claim',
    entityId: lease.id,
    data: { generation: lease.generation, holder_id: lease.holderId, expired_at: lease.expiresAt },
  });
}

export interface AcquireInput {
  ttl_seconds?: unknown;
  role?: unknown;
  worktree_path?: unknown;
  note?: unknown;
}

function leaseRow(command: BoardCommand, board: BoardRow, card: CardRow, generation: number, input: AcquireInput, ttl: number) {
  const role = input.role === undefined || input.role === null ? null : normalizeProjectBoardRole(input.role);
  if (input.role !== undefined && input.role !== null && !role)
    throw validation([fieldError('role', 'format', `role is one of ${PROJECT_BOARD_ROLES.join(', ')}.`)]);
  if (input.note !== undefined && input.note !== null && (typeof input.note !== 'string' || input.note.length > LIMITS.noteMax))
    throw validation([fieldError('note', 'max', `note is text of at most ${LIMITS.noteMax} characters.`)]);
  if (input.worktree_path !== undefined && input.worktree_path !== null && (typeof input.worktree_path !== 'string' || input.worktree_path.length > 1024))
    throw validation([fieldError('worktree_path', 'max', 'worktree_path is an absolute path of at most 1024 characters.')]);
  const binding = command.actor.binding;
  const channel = command.actor.channel === 'system' ? 'import' : command.actor.channel;
  return {
    id: randomUUID(),
    boardId: board.id,
    cardId: card.id,
    generation,
    holderId: command.actor.principalId,
    channel,
    role,
    hostId: binding?.hostId ?? null,
    sessionId: binding?.nativeInstanceId ? binding.sessionId : null,
    bindingGeneration: binding?.nativeInstanceId ? binding.bindingGeneration : null,
    nativeInstanceId: binding?.nativeInstanceId ?? null,
    worktreePath: (input.worktree_path as string | undefined) ?? binding?.worktreePath ?? null,
    note: (input.note as string | undefined) ?? null,
    acquiredAt: command.now,
    renewedAt: null,
    expiresAt: iso(command.nowMs + ttl * 1000),
    disconnectedAt: null,
    releasedAt: null,
    releaseReason: null,
    releasedById: null,
  } satisfies Row<'boardLeases'>;
}

function stageAcquire(command: BoardCommand, board: BoardRow, card: CardRow, input: AcquireInput): LeaseRow {
  const ttl = ttlSeconds(board, input.ttl_seconds);
  const generation = card.leaseGeneration + 1;
  const row = leaseRow(command, board, card, generation, input, ttl);
  stageUpdate(command.ctx, 'boardCards', card.id, { leaseGeneration: generation });
  stageInsert(command.ctx, 'boardLeases', row);
  stageBoardEvent(command, {
    projectId: board.projectId,
    type: 'claim.acquired',
    cardId: card.id,
    entityType: 'claim',
    entityId: row.id,
    data: { generation, expires_at: row.expiresAt, role: row.role, connection_bound: Boolean(row.nativeInstanceId) },
  });
  return command.ctx.draft.get('boardLeases', row.id)!;
}

export function acquireLease(command: BoardCommand, board: BoardRow, card: CardRow, input: AcquireInput): LeaseView {
  if (!canClaim(command.actor, cardAccess(command.ctx.draft, card)))
    throw forbidden('You may not take a lease on this card.', [card.id]);
  const existing = activeLease(command.ctx.draft, card.id);
  if (existing) {
    if (leaseLive(command.runtime, existing, command.nowMs)) throw busy(command, existing);
    lapsed(command, existing, board);
  }
  const current = command.ctx.draft.get('boardCards', card.id)!;
  return leaseView(command.runtime, stageAcquire(command, board, current, input), command.nowMs);
}

/** Checks a lease proof for a change to the card. */
export function requireLease(command: BoardCommand, card: CardRow, proof: LeaseProof | null): LeaseRow {
  if (!proof)
    throw new BoardError('claim_required', 'This change needs a valid lease proof (lease_id, generation).', {
      ids: [card.id],
      fieldErrors: [
        fieldError('lease', 'required', 'Missing.', 'Take a lease with board_claim_acquire and send the proof it returns.'),
      ],
    });
  const lease = command.ctx.draft.get('boardLeases', proof.lease_id);
  if (!lease || lease.releasedAt) {
    if (proof.generation >= 1 && proof.generation <= card.leaseGeneration)
      throw new BoardError('claim_expired', 'The lease is no longer active (released, expired or taken over).', {
        ids: [card.id],
        details: {
          current_generation: card.leaseGeneration,
          next_step: 'Read the card again, take a new lease and check your change against the current state.',
        },
      });
    throw new BoardError('claim_invalid', 'The lease proof does not match this card.', {
      ids: [card.id],
      details: { next_step: 'Read the card again and take a lease.' },
    });
  }
  if (
    lease.cardId !== card.id ||
    lease.generation !== proof.generation ||
    lease.generation !== card.leaseGeneration ||
    lease.holderId !== command.actor.principalId
  )
    throw new BoardError('claim_invalid', 'The lease proof does not match this card, generation or holder.', {
      ids: [card.id],
      details: { next_step: 'Read the card again and take a lease.' },
    });
  if (!leaseLive(command.runtime, lease, command.nowMs))
    throw new BoardError('claim_expired', 'The lease has lapsed.', {
      ids: [card.id],
      details: {
        release_reason: 'expired',
        next_step: 'Read the card again, take a new lease and check your change against the current state.',
      },
    });
  return lease;
}

export function renewLease(command: BoardCommand, board: BoardRow, card: CardRow, proof: LeaseProof | null, rawTtl?: unknown): LeaseView {
  const lease = requireLease(command, card, proof);
  const ttl = ttlSeconds(board, rawTtl);
  const expiresAt = iso(Math.max(Date.parse(lease.expiresAt), command.nowMs + ttl * 1000));
  // A resumed holder (same address, new session or instance) binds the lease to
  // its attached instance again, so the lease lives by the connection once more.
  const binding = command.actor.binding;
  const rebind =
    binding?.nativeInstanceId &&
    (lease.sessionId !== binding.sessionId ||
      lease.bindingGeneration !== binding.bindingGeneration ||
      lease.nativeInstanceId !== binding.nativeInstanceId ||
      lease.disconnectedAt)
      ? {
          hostId: binding.hostId,
          sessionId: binding.sessionId,
          bindingGeneration: binding.bindingGeneration,
          nativeInstanceId: binding.nativeInstanceId,
          disconnectedAt: null,
        }
      : {};
  // A heartbeat: no event, no card revision.
  const renewed = stageUpdate(command.ctx, 'boardLeases', lease.id, { expiresAt, renewedAt: command.now, ...rebind }) as LeaseRow;
  return leaseView(command.runtime, renewed, command.nowMs);
}

export function releaseLease(
  command: BoardCommand,
  board: BoardRow,
  card: CardRow,
  proof: LeaseProof | null,
  reason: ReleaseReason = 'released',
): { released: true; lease_id: string; generation: number } {
  const lease = requireLease(command, card, proof);
  endLease(command, lease, reason);
  stageBoardEvent(command, {
    projectId: board.projectId,
    type: 'claim.released',
    cardId: card.id,
    entityType: 'claim',
    entityId: lease.id,
    data: { generation: lease.generation, reason },
  });
  return { released: true, lease_id: lease.id, generation: lease.generation };
}

export interface TakeoverInput extends AcquireInput {
  observed_generation?: unknown;
  mode?: unknown;
  reason?: unknown;
}

/**
 * Breaks or takes another principal's lease. The caller names the generation
 * it observed, so it cannot take a lease that changed hands meanwhile. A
 * manager may take any lease; an agent only one whose holder is detached.
 */
export function takeoverLease(
  command: BoardCommand,
  board: BoardRow,
  card: CardRow,
  input: TakeoverInput,
): { broken: LeaseView; claim: LeaseView | null } {
  const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
  const mode = input.mode;
  const errors = [];
  if (!reason) errors.push(fieldError('reason', 'required', 'Say why the lease is broken or taken.'));
  else if (reason.length > LIMITS.reasonMax) errors.push(fieldError('reason', 'max', `At most ${LIMITS.reasonMax} characters.`));
  if (mode !== 'break' && mode !== 'take') errors.push(fieldError('mode', 'format', 'mode is "break" or "take".'));
  if (typeof input.observed_generation !== 'number')
    errors.push(fieldError('observed_generation', 'required', 'Send the generation of the lease you observed.'));
  if (errors.length) throw validation(errors, undefined, [card.id]);
  if (!canTakeOverDetachedLease(command.actor) && !canTakeOverLiveLease(command.actor))
    throw forbidden('Only managers and agents take over leases.', [card.id]);
  const current = activeLease(command.ctx.draft, card.id);
  if (!current)
    throw new BoardError('claim_invalid', 'No lease is active any more (it lapsed or was released). Take one with board_claim_acquire.', {
      ids: [card.id],
      details: { current_generation: card.leaseGeneration },
    });
  if (current.generation !== input.observed_generation)
    throw new BoardError('claim_invalid', 'The observed generation does not match the active lease.', {
      ids: [card.id],
      details: { claim: leaseView(command.runtime, current, command.nowMs, false) },
    });
  const live = leaseLive(command.runtime, current, command.nowMs);
  const holderAttached = leaseAttached(command.runtime, current) || (!leaseBound(current) && live);
  if (holderAttached && current.holderId !== command.actor.principalId && !canTakeOverLiveLease(command.actor))
    throw busy(command, current);
  endLease(command, current, 'taken_over');
  stageBoardEvent(command, {
    projectId: board.projectId,
    type: 'claim.taken_over',
    cardId: card.id,
    entityType: 'claim',
    entityId: current.id,
    data: { previous_holder_id: current.holderId, previous_generation: current.generation, mode, reason },
  });
  const broken = leaseView(command.runtime, { ...current, releasedAt: command.now, releaseReason: 'taken_over' }, command.nowMs, false);
  const fresh = command.ctx.draft.get('boardCards', card.id)!;
  if (mode === 'take') return { broken, claim: leaseView(command.runtime, stageAcquire(command, board, fresh, input), command.nowMs) };
  // A break still raises the generation, so the old proof is surely worthless.
  stageUpdate(command.ctx, 'boardCards', card.id, { leaseGeneration: fresh.leaseGeneration + 1 });
  return { broken, claim: null };
}

/**
 * Runs a card change under a lease. MCP callers send their proof. The console
 * and Chatty need none: they use their own live lease if they hold one, else a
 * short lease acquired and released inside this command, refused with
 * `claim_busy` while anyone else holds the card.
 */
export function withCardLease<T>(
  command: BoardCommand,
  board: BoardRow,
  card: CardRow,
  rawProof: unknown,
  run: (lease: LeaseRow | null) => T,
): T {
  const proof = parseProof(rawProof);
  const channel = command.actor.channel;
  if (proof || channel === 'mcp') return run(requireLease(command, card, proof));
  return withShortLease(command, board, card, run);
}

/**
 * The caller's own live lease on the card, else a short lease inside this
 * command; `claim_busy` while anyone else holds it. The console, Chatty and the
 * 1.0 tool adapters change cards this way. A caller without an agent identity
 * (the 1.0 tools of a host without a session) takes no short lease at all.
 */
export function withShortLease<T>(
  command: BoardCommand,
  board: BoardRow,
  card: CardRow,
  run: (lease: LeaseRow | null) => T,
  options: { record?: boolean } = {},
): T {
  const existing = activeLease(command.ctx.draft, card.id);
  if (existing && leaseLive(command.runtime, existing, command.nowMs)) {
    if (existing.holderId === command.actor.principalId) return run(existing);
    throw busy(command, existing);
  }
  if (existing) lapsed(command, existing, board);
  // A 1.0 tool caller without an agent identity (kind host) holds no lease at all.
  if ((options.record ?? command.actor.kind !== 'host') === false) return run(null);
  const generation = card.leaseGeneration + 1;
  stageUpdate(command.ctx, 'boardCards', card.id, { leaseGeneration: generation });
  const row = leaseRow(command, board, card, generation, {}, LEASE.consoleShortTtl);
  // The short lease never leaves this command: history in SQL only.
  stageColdInsert(command.ctx, 'boardLeases', { ...row, releasedAt: command.now, releaseReason: 'console_short', releasedById: command.actor.principalId });
  return run(null);
}

/**
 * Deadline handler: ends an active lease that is no longer live. A lease that
 * was renewed or whose holder reattached is left alone; the tracker schedules
 * its next deadline.
 */
export function expireLeaseIfLapsed(command: BoardCommand, leaseId: string): boolean {
  const lease = command.ctx.draft.get('boardLeases', leaseId);
  if (!lease || lease.releasedAt || leaseLive(command.runtime, lease, command.nowMs)) return false;
  const board = command.ctx.draft.get('boardBoards', lease.boardId);
  if (!board) {
    endLease(command, lease, 'expired', lease.expiresAt);
    return true;
  }
  lapsed(command, lease, board);
  return true;
}
