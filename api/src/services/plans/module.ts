/**
 * The module switch `plans_enabled` (D13, default off) and the open-role query
 * the MCP listing gate uses: while the module is off, plan tools stay listed
 * for a host whose agent address still holds a role in an open plan, so that
 * plan can drain.
 */
import type { OwnerStateSnapshot } from '../../control-plane/state/store.js';
import { isTruthyFlagValue } from '../settings.js';
import { PLANS_ENABLED_FLAG, type PlanHead, type StepRow } from './contract.js';
import type { PlanRole } from './brief.js';
import { isTerminal } from './steps.js';
import type { TableSource } from './store.js';

export function plansEnabled(snapshot: Pick<OwnerStateSnapshot, 'setting'>): boolean {
  return isTruthyFlagValue(snapshot.setting(PLANS_ENABLED_FLAG), false);
}

export interface PlanRoleEntry {
  plan: PlanHead;
  role: Exclude<PlanRole, 'handoff' | 'none'>;
  stepKeys: string[];
}

/** Every open plan in which this address coordinates or holds a non-terminal step; most recently updated first. */
export function planRolesFor(source: TableSource, addressId: string): PlanRoleEntry[] {
  const roles = new Map<string, PlanRoleEntry>();
  for (const plan of source.table('plans').by('coordinatorAddressId', addressId) as PlanHead[]) {
    if (plan.state !== 'completed') roles.set(plan.id, { plan, role: 'coordinator', stepKeys: [] });
  }
  for (const step of source.table('planSteps').by('assigneeAddressId', addressId) as StepRow[]) {
    if (isTerminal(step.status)) continue;
    const plan = source.table('plans').get(step.planId) as PlanHead | undefined;
    if (!plan || plan.state === 'completed') continue;
    const entry = roles.get(plan.id) ?? { plan, role: 'assignee' as const, stepKeys: [] };
    entry.stepKeys.push(step.stepKey);
    roles.set(plan.id, entry);
  }
  return [...roles.values()].sort((a, b) => b.plan.updatedAt.localeCompare(a.plan.updatedAt) || a.plan.slug.localeCompare(b.plan.slug));
}

/** Whether any agent address of this host holds an open plan role (the drain rule of the tool listing). */
export function hostHoldsPlanRole(snapshot: OwnerStateSnapshot, hostId: number): boolean {
  for (const address of snapshot.table('agentBusAddresses').by('hostId', hostId)) {
    if (planRolesFor(snapshot, address.id).length) return true;
  }
  return false;
}

/**
 * The coordinator's live lifecycle: the current session of its address (a
 * resume moves the address to a new session row), else the recorded session.
 */
export function coordinatorSession(snapshot: OwnerStateSnapshot, plan: Pick<PlanHead, 'coordinatorAddressId' | 'coordinatorSessionId'>) {
  const address = plan.coordinatorAddressId ? snapshot.addresses.get(plan.coordinatorAddressId) : undefined;
  const id = address?.currentSessionId ?? plan.coordinatorSessionId;
  return id ? snapshot.sessions.get(id) : undefined;
}

/** Connected: a live coordinator session and no detachment recorded. */
export function coordinatorConnected(snapshot: OwnerStateSnapshot, plan: PlanHead): boolean {
  const session = coordinatorSession(snapshot, plan);
  return Boolean(session && !session.endedAt && !plan.coordinatorDetachedAt);
}
