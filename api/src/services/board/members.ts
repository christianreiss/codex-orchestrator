/**
 * Who belongs to a project's board: console users who may participate, and
 * the agents that have worked on it (authors, lease holders, askers and
 * recipients). Questions may be addressed to any active agent address and to
 * active console users holding `projects.participate`.
 */
import type { OwnerStateSnapshot } from '../../control-plane/state/store.js';
import { capabilitiesForRole } from '../../security/capabilities.js';
import type { BoardRow } from './model.js';
import { adminPrincipal, agentPrincipal, principalAddressId, principalAdminId } from './principal.js';

export interface BoardMember {
  id: string;
  kind: 'agent' | 'admin';
  name: string;
  engine?: string;
  host_id?: number;
  roles: string[];
}

function adminMember(snapshot: OwnerStateSnapshot, userId: number): BoardMember | null {
  const user = snapshot.table('adminUsers').get(userId);
  if (!user || user.active !== 1) return null;
  const capabilities = capabilitiesForRole(user.accessLevel);
  if (!capabilities.includes('projects.participate')) return null;
  return {
    id: adminPrincipal(user.id),
    kind: 'admin',
    name: user.name || user.username,
    roles: capabilities.includes('projects.manage') ? ['manage', 'participate'] : ['participate'],
  };
}

function agentMember(snapshot: OwnerStateSnapshot, addressId: string): BoardMember | null {
  const address = snapshot.addresses.get(addressId);
  if (!address || address.enabled !== 1 || address.archivedAt) return null;
  return {
    id: agentPrincipal(address.id),
    kind: 'agent',
    name: address.displayAlias || address.launchName || address.address,
    engine: address.engine,
    host_id: address.hostId,
    roles: ['agent'],
  };
}

/** Whether a question may be addressed to this principal. */
export function isQuestionRecipient(snapshot: OwnerStateSnapshot, principalId: string): boolean {
  const addressId = principalAddressId(principalId);
  if (addressId) return agentMember(snapshot, addressId) !== null;
  const userId = principalAdminId(principalId);
  return userId !== null && adminMember(snapshot, userId) !== null;
}

export function boardMembers(snapshot: OwnerStateSnapshot, board: BoardRow): BoardMember[] {
  const members = new Map<string, BoardMember>();
  for (const user of snapshot.table('adminUsers').all()) {
    const member = adminMember(snapshot, user.id);
    if (member) members.set(member.id, member);
  }
  const seen = new Set<string>();
  const note = (id: string | null | undefined) => {
    if (id && id.startsWith('agent:')) seen.add(id);
  };
  for (const card of snapshot.table('boardCards').by('boardId', board.id)) {
    note(card.createdById);
    note(card.updatedById);
  }
  for (const lease of snapshot.table('boardLeases').by('boardId', board.id)) note(lease.holderId);
  for (const question of snapshot.table('boardQuestions').by('projectId', board.projectId)) {
    note(question.authorId);
    for (const recipient of snapshot.table('boardQuestionRecipients').by('questionId', question.id)) note(recipient.recipientId);
  }
  for (const id of seen) {
    const member = agentMember(snapshot, principalAddressId(id)!);
    if (member) members.set(member.id, member);
  }
  return [...members.values()].sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name));
}
