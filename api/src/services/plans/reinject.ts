/**
 * Re-injection of the plan brief (§5): the server side of layers L1 and L2.
 *
 * - L1: a wake, watchdog, quota-switch or auth-switch continuation and the
 *   `ACCOUNT/1` notice carry the target address's current brief, rendered when
 *   the message is staged (D10), never stored in the schedule prompt.
 * - L2: the session's native, poll (`mailbox`) and `self` responses carry
 *   `plan_brief_digest` (and the text) for a cxx that announced
 *   `plan_notice_version >= 1`; cxx publishes its `plannotice` on a change.
 *
 * Everything here is read-only against an owner snapshot or draft, and
 * disappears while `plans_enabled` is off (D13): the drain keeps the tools,
 * never the injected text.
 */
import { isTruthyFlagValue } from '../settings.js';
import { sha256Hex } from '../../security/hash.js';
import type { OwnerStateSnapshot } from '../../control-plane/state/store.js';
import { ENGINE_CLAUDE, ENGINE_CODEX, ENGINE_GROK, ENGINE_KIMI } from '../../util/engine.js';
import { LARGE_WORK, PLANS_ENABLED_FLAG } from './contract.js';
import { currentStep, renderPlanBrief } from './brief.js';
import { planRolesFor, type PlanRoleEntry } from './module.js';
import { liveView, type TableSource } from './store.js';

/** The protocol a cxx announces in `adapter_capabilities` once it delivers `plannotice` (D13). */
export const PLAN_NOTICE_VERSION = 1;

/** `plans_enabled` read from any owner view (snapshot or command draft). */
export function plansEnabledIn(source: TableSource): boolean {
  return isTruthyFlagValue(source.table('versions').get(PLANS_ENABLED_FLAG)?.version ?? null, false);
}

export interface AddressBrief {
  entry: PlanRoleEntry;
  brief: string;
  currentStep: string | null;
  /** Further open plan roles of the address beyond the one rendered. */
  others: number;
}

/**
 * The brief of this address's active plan role: the most recently updated one
 * when it holds several (`agent_self.plan`). Null without an open plan role.
 */
export function addressBrief(source: TableSource, addressId: string): AddressBrief | null {
  const roles = planRolesFor(source, addressId);
  const entry = roles[0];
  if (!entry) return null;
  const view = liveView(source, entry.plan);
  return {
    entry,
    brief: renderPlanBrief(view, { role: entry.role, stepKeys: entry.stepKeys }),
    currentStep: currentStep(view)?.stepKey ?? null,
    others: roles.length - 1,
  };
}

/**
 * The sentence cxx puts in front of Claude right after the requester approved a
 * native plan (PostToolUse on ExitPlanMode). Conditional on purpose: the hook
 * fires for every approval, small changes included. Null while the module is
 * off. An address with an open plan role is pointed at that plan.
 */
export function planApprovalNote(source: TableSource, addressId: string): string | null {
  if (!plansEnabledIn(source)) return null;
  const entry = planRolesFor(source, addressId)[0];
  if (entry)
    return `Plans are on and you already hold a role in plan ${entry.plan.slug}. If the approved plan belongs to that task, work it there (plan_next) instead of creating a second plan; create a new one with plan_create only for a different task that is ${LARGE_WORK}.`;
  return `Plans are on. If the approved work is ${LARGE_WORK} or the requester asked for a plan, record it with plan_create before changing anything and work it there. A small change gets no plan.`;
}

/**
 * The digest cxx compares to decide whether a session sees the brief again.
 * The `Last:` line (the journal tail) is left out on purpose: a subagent's
 * progress journal would otherwise re-inject 1,200 characters into its
 * coordinator on every line it writes (R5). A changed step, decision,
 * complaint, rule or role still changes the digest.
 */
export function briefDigest(brief: string): string {
  return sha256Hex(brief.split('\n').filter((line) => !line.startsWith('Last: ')).join('\n'));
}

/**
 * L1: the content a server-built message carries for an address: the text as
 * given, plus the address's current brief when it holds an open plan role and
 * the module is on. Never throws: a render problem must not fail the delivery.
 */
export function withPlanBrief(source: TableSource, addressId: string, content: string): string {
  try {
    if (!plansEnabledIn(source)) return content;
    const brief = addressBrief(source, addressId);
    return brief ? `${content}\n\n${brief.brief}` : content;
  } catch {
    return content;
  }
}

/**
 * L1 for a notice sent to several addresses at once (`ACCOUNT/1`): one body
 * per distinct text, each address once. Addresses without an open plan role
 * share the plain body.
 */
export function bodiesWithPlanBrief(source: TableSource, addressIds: string[], content: string): Map<string, string[]> {
  const bodies = new Map<string, string[]>();
  for (const address of new Set(addressIds)) {
    const body = withPlanBrief(source, address, content);
    bodies.set(body, [...(bodies.get(body) ?? []), address]);
  }
  return bodies;
}

function noticeVersion(capabilities: unknown): number {
  const value = (capabilities as Record<string, unknown> | null | undefined)?.plan_notice_version;
  return typeof value === 'number' ? value : 0;
}

export interface SessionBriefFields {
  plan_brief?: string | null;
  plan_brief_digest?: string | null;
}

/**
 * L2: the fields a session's poll and self responses carry. Absent for a
 * session whose cxx did not announce `plan_notice_version >= 1` and while the
 * module is off; null when the session's address holds no open plan role.
 */
export function sessionBriefFields(snapshot: OwnerStateSnapshot, sessionId: string, options: { text?: boolean } = {}): SessionBriefFields {
  try {
    const session = snapshot.sessions.get(sessionId);
    if (!session || noticeVersion(session.adapterCapabilities) < PLAN_NOTICE_VERSION || !plansEnabledIn(snapshot)) return {};
    const brief = session.agentBusAddressId ? addressBrief(snapshot, session.agentBusAddressId) : null;
    const digest = brief ? briefDigest(brief.brief) : null;
    return options.text === false ? { plan_brief_digest: digest } : { plan_brief: brief?.brief ?? null, plan_brief_digest: digest };
  } catch {
    return {};
  }
}

/** How a session's brief comes back after a context loss (§5.3), for the console's Agent info sheet. */
export interface PlanReinjection {
  /** A session start or resume puts the brief in front of the agent. */
  session_start: boolean;
  /**
   * After compaction: `hook` (a native hook carries it into context), `next_turn`
   * (the next prompt hook or `cxx-agent` tool result) or `none` (no signal;
   * guidance and `agent_self` only).
   */
  compaction: 'hook' | 'next_turn' | 'none';
}

/**
 * Derived on the server from the engine and the session's announced
 * `plan_notice_version` (the capability file is one for every persona, so
 * the delivery class cannot be a capability). Recorded per engine in
 * `docs/engine-parity.md`.
 */
export function planReinjection(engine: string, capabilities: unknown): PlanReinjection {
  if (noticeVersion(capabilities) < PLAN_NOTICE_VERSION) return { session_start: false, compaction: 'none' };
  switch (engine) {
    case ENGINE_CLAUDE:
      return { session_start: true, compaction: 'hook' };
    case ENGINE_KIMI:
      return { session_start: true, compaction: 'next_turn' };
    case ENGINE_GROK:
    case ENGINE_CODEX:
      return { session_start: true, compaction: 'none' };
    default:
      return { session_start: false, compaction: 'none' };
  }
}
