/**
 * Who acts on the board, and with which role. This is the one place where a
 * transport identity becomes a board principal and where capabilities map to
 * board roles (design D3, D4).
 *
 *   agent:<agent_bus_addresses.id>   an agent session with Agent Messaging; role `agent`
 *   admin:<admin_users.id>           a console user (also Chatty acting for them)
 *   system                           import, deadlines, presence reconciliation
 *   legacy:host:<id>[:<username>]    attribution of imported rows only, never an actor
 *
 * The address is the identity: the sub-agents of a launch and its resumed
 * lifecycles share it. A lease additionally records the session, binding
 * generation and native instance, for liveness, not for authority.
 */
import type { OwnerRuntime } from '../../control-plane/state/runtime.js';
import type { OwnerStateSnapshot } from '../../control-plane/state/store.js';
import { currentNativePrincipal, type NativePrincipal } from '../../control-plane/state/native-principal.js';
import { ownedNativeSession } from '../../control-plane/state/messaging.js';
import { nativeClaimAttachment } from '../../control-plane/state/resource-claims.js';
import { capabilitiesForRole } from '../../security/capabilities.js';
import { readWorkspace } from '../agent-messaging/workspace.js';
import { BoardError, fieldError } from './errors.js';

/**
 * `manage`: board administration and every card action (capability `projects.manage`).
 * `agent`: every card, evidence, lease, question and comment action, but no board
 *   administration and no takeover of a lease whose holder is still attached.
 * `participate`: intake cards, own intake edits, comments and questions where the
 *   lane allows participants, answers to questions addressed to oneself (`projects.participate`).
 * `read`: nothing that writes (`projects.read`).
 */
export type BoardRole = 'manage' | 'agent' | 'participate' | 'read';
/**
 * How the actor reached the board; `portal` is an operator answering in an
 * agent conversation, `compat` a 1.0 board tool (`project_card_*`, the 1.0
 * console card routes) running over this board.
 */
export type BoardChannel = 'mcp' | 'console' | 'chatty' | 'portal' | 'import' | 'system' | 'compat';
export type BoardPrincipalKind = 'agent' | 'admin' | 'system' | 'host';

export interface BoardBinding {
  readonly hostId: number;
  readonly sessionId: string;
  readonly bindingGeneration: number;
  /** The attached native instance, when one was proven at the time of the call. */
  readonly nativeInstanceId: string | null;
  readonly worktreePath: string | null;
}

export interface BoardActor {
  readonly principalId: string;
  readonly kind: BoardPrincipalKind;
  readonly role: BoardRole;
  readonly channel: BoardChannel;
  readonly display: string;
  readonly binding?: BoardBinding;
}

export const SYSTEM_ACTOR: BoardActor = Object.freeze({
  principalId: 'system',
  kind: 'system',
  role: 'manage',
  channel: 'system',
  display: 'System',
});

const AGENT_PREFIX = 'agent:';
const ADMIN_PREFIX = 'admin:';
export const agentPrincipal = (addressId: string) => AGENT_PREFIX + addressId;
export const adminPrincipal = (userId: number) => ADMIN_PREFIX + userId;
/** Attribution of a caller without an agent identity; the user name is cut to fit the 191-character principal columns. */
export const legacyHostPrincipal = (hostId: number | null, username?: string | null) =>
  `legacy:host:${hostId ?? 0}${username ? ':' + username.slice(0, 128) : ''}`;
/** The host of a `legacy:host:<id>[:user]` principal, for the 1.0 `source_host_id`. */
export function legacyHostId(id: string): number | null {
  const match = /^legacy:host:(\d+)/.exec(id);
  const value = match ? Number(match[1]) : NaN;
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}
export const principalAddressId = (id: string) => (id.startsWith(AGENT_PREFIX) ? id.slice(AGENT_PREFIX.length) : null);
export const principalAdminId = (id: string) => {
  if (!id.startsWith(ADMIN_PREFIX)) return null;
  const value = Number(id.slice(ADMIN_PREFIX.length));
  return Number.isSafeInteger(value) && value > 0 ? value : null;
};

/** The board role of a console user, from the capabilities their role holds. */
export function boardRoleForCapabilities(capabilities: readonly string[]): BoardRole {
  if (capabilities.includes('projects.manage')) return 'manage';
  if (capabilities.includes('projects.participate')) return 'participate';
  return 'read';
}

/** Manager-like roles act on every card like the original board's administrator. */
export const actsAsManager = (actor: BoardActor) => actor.role === 'manage' || actor.role === 'agent';

export interface AdminIdentity {
  readonly id: number;
  readonly name: string;
  /** The stored access level; its capabilities decide the board role. */
  readonly accessLevel: string;
}

/** A console user, Chatty acting for them after a confirmed change card, or their answer in the agent portal. */
export function boardActorFromAdmin(user: AdminIdentity, channel: 'console' | 'chatty' | 'portal' = 'console'): BoardActor {
  return Object.freeze({
    principalId: adminPrincipal(user.id),
    kind: 'admin',
    role: boardRoleForCapabilities(capabilitiesForRole(user.accessLevel)),
    channel,
    display: user.name,
  });
}

/** An MCP caller without a proven agent identity may read, never write. */
export function boardReadActor(hostId: number): BoardActor {
  return Object.freeze({
    principalId: `host:${hostId}`,
    kind: 'host',
    role: 'read',
    channel: 'mcp',
    display: `Host ${hostId}`,
  });
}

const IDENTITY_NEXT_STEP =
  'Start the session through cxx with Agent Messaging on, then read agent_self; board writes act as that address.';

export function identityRequired(message: string): BoardError {
  return new BoardError('board_identity_required', message, {
    fieldErrors: [fieldError('principal', 'required', message, IDENTITY_NEXT_STEP)],
  });
}

interface SessionFacts {
  readonly id: string;
  readonly hostId: number;
  readonly bindingGeneration: number;
  readonly agentBusAddressId: string | null;
  readonly workspace?: unknown;
  readonly cwd?: string | null;
}

/**
 * The agent principal of an authenticated session. Separate from the transport
 * proof so the address rule can be checked on its own: a session without an
 * active address (Agent Messaging off) cannot write.
 */
export function boardActorFromSession(
  snapshot: OwnerStateSnapshot,
  session: SessionFacts,
  nativeInstanceId: string | null,
): BoardActor {
  const addressId = session.agentBusAddressId;
  if (!addressId) throw identityRequired('This session has no agent address, so it cannot write to the board.');
  const address = snapshot.addresses.get(addressId);
  if (!address || address.enabled !== 1 || address.archivedAt)
    throw identityRequired('The agent address of this session is not active, so it cannot write to the board.');
  const workspace = readWorkspace(session.workspace);
  return Object.freeze({
    principalId: agentPrincipal(addressId),
    kind: 'agent',
    role: 'agent',
    channel: 'mcp',
    display: address.displayAlias || address.launchName || address.address,
    binding: Object.freeze({
      hostId: session.hostId,
      sessionId: session.id,
      bindingGeneration: session.bindingGeneration,
      nativeInstanceId,
      worktreePath: workspace?.git_root ?? workspace?.cwd ?? session.cwd ?? null,
    }),
  });
}

/**
 * The board actor of an MCP call. Writes need the transport-supplied native
 * proof of a session on this host with an agent address (`required`); reads
 * fall back to a read-only host actor.
 */
export function boardActorFromMcp(
  runtime: OwnerRuntime,
  hostId: number,
  options: { required: boolean; native?: NativePrincipal },
): BoardActor {
  const native = options.native ?? currentNativePrincipal();
  if (!native) {
    if (options.required)
      throw identityRequired('Board writes need an authenticated agent session; this call carries none.');
    return boardReadActor(hostId);
  }
  const snapshot = runtime.state.snapshot();
  const { session } = ownedNativeSession(snapshot, native.sessionId, native.bridgeToken);
  if (session.hostId !== hostId) throw identityRequired('The agent session belongs to another host.');
  try {
    const attachment = nativeClaimAttachment(runtime, session);
    return boardActorFromSession(snapshot, session, attachment?.scope.native_instance_id ?? null);
  } catch (error) {
    if (!options.required && error instanceof BoardError) return boardReadActor(hostId);
    throw error;
  }
}
