import type { OwnerStateSnapshot } from '../control-plane/state/store.js';
import type { OwnerWorkObligation } from './owner-worker.js';
import type { MessagingMaintenanceFacts } from './owner-maintenance.js';
import { dependencyRevision } from './schedule-obligations.js';
import { HOST_CHECKPOINTS_SINCE, hostCheckpointInterval, needsHostTransportGuard, OPEN_HOST_TRANSPORT, hostPruneDeadlines } from '../services/host-pruning.js';
import { receiverState, RECEIVER_FRESH_MS } from '../services/agent-receiver-state.js';

export const PORTAL_MAINTENANCE_TABLES = [
  'versions',
  'hosts',
  'agentSessions',
  'agentPrompts',
  'agentBusAddresses',
  'agentBusMessages',
  'agentRebootHandoffs',
  'agentResourceClaims',
  'agentSchedules',
  'agentWatchdogs',
  'agentRoleProposals',
  'agentChatNotices',
  'agentChatAttachments',
  'hostDaemonPortalBindings',
  'hostDaemonSessions',
  'agentBusGroups',
  'agentBusConferences',
  'agentScopes',
  'workflowRuns',
] as const;
export function portalObligations(
  snapshot: OwnerStateSnapshot,
  facts: MessagingMaintenanceFacts,
  graceUntil: number,
  activity: (hostId: number) => { connected: boolean; transportConnected?: boolean; lastAt: number | null } = () => ({
    connected: false,
    lastAt: null,
  }),
): OwnerWorkObligation[] {
  const revision = `${dependencyRevision(snapshot, PORTAL_MAINTENANCE_TABLES)}:${facts.revision()}`;
  const work: OwnerWorkObligation[] = [];
  const add = (key: string, at: number) => {
    if (Number.isFinite(at)) work.push({ key, revision, dueAt: at });
  };
  for (const session of snapshot.sessions.all()) {
    // Ended-session expiry belongs exclusively to the retention index. A
    // per-session obligation with this global input revision would rerun a
    // protected zero-change sweep on every unrelated heartbeat or message.
    if (session.endedAt) continue;
    // A lost connection or expired authentication token does not prove native
    // process exit. Retain resumable identities and accepted work until an
    // authoritative roster/exit command applies a terminal transition.
    const receiver = receiverState(session.receiver);
    if (
      receiver &&
      snapshot
        .table('agentPrompts')
        .all()
        .some((row) => row.sessionId === session.id && row.status === 'open') &&
      !snapshot
        .table('hostDaemonPortalBindings')
        .all()
        .some((row) => row.portalSessionId === session.id)
    ) {
      if (receiver.failure || receiver.portal_closed) add(`receiver:${session.id}`, 0);
      else if (!facts.receiverConnected(session.id, session.bindingGeneration, receiver.generation))
        add(`receiver:${session.id}`, Date.parse(receiver.heartbeat_at) + RECEIVER_FRESH_MS);
    }
  }
  const rawDays = Number(snapshot.setting('inactivity_window_days') ?? 30);
  const days = Number.isFinite(rawDays) ? Math.max(0, Math.min(60, rawDays)) : 30;
  const since = snapshot.setting(HOST_CHECKPOINTS_SINCE);
  for (const host of snapshot.hosts.all()) {
    if (host.internalRole) continue;
    const observed = activity(host.id);
    const deadlines = hostPruneDeadlines(host, days, observed.lastAt, graceUntil, since);
    add(`host:expiry:${host.id}`, deadlines.expired);
    const marked = host.transportPruneGuard === OPEN_HOST_TRANSPORT;
    const wantsMarker = !!observed.transportConnected && needsHostTransportGuard(host);
    if (marked !== wantsMarker) add(`host:transport:${host.id}`, 0);
    if (!observed.connected) {
      add(`host:inactive:${host.id}`, deadlines.inactive);
      add(`host:provision:${host.id}`, deadlines.never_provisioned);
    } else if (!wantsMarker && !host.expiresAt && host.status === 'active') {
      add(`host:checkpoint:${host.id}`, Date.parse(host.lastContactAt ?? host.createdAt) + hostCheckpointInterval(host));
    }
  }
  for (const file of snapshot.table('agentChatAttachments').all()) {
    if (file.status === 'retired') add(`attachment:${file.id}`, 0);
    // Age-based upload cleanup uses the policy-aware retention index. A
    // per-file obligation would retry protected uploads on every heartbeat.
    // Scope removal can orphan even a previously published attachment.
    const exists =
      snapshot.sessions.get(file.sessionId) ||
      snapshot.table('hostDaemonSessions').get(file.sessionId) ||
      snapshot.table('agentBusGroups').get(file.sessionId) ||
      snapshot.table('agentBusConferences').get(file.sessionId) ||
      snapshot.table('agentScopes').get(file.sessionId) ||
      snapshot
        .table('hostDaemonPortalBindings')
        .all()
        .some((row) => row.daemonSessionId === file.sessionId && snapshot.sessions.get(row.portalSessionId));
    if (!exists) add(`attachment:orphan:${file.id}`, 0);
  }
  return work;
}
