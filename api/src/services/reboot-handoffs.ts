import { ownerRuntimeFor } from '../control-plane/state/runtime.js';
import {
  prepareOwnedReboot,
  armOwnedReboot,
  finishOwnedReboot,
  disarmOwnedReboot,
  ownedHandoffView,
} from './reboot-handoffs/owner.js';
import type { Database } from '../db/client.js';
import type { Keyring } from '../security/keyring.js';
import { NotFoundError } from '../http/errors.js';
import { nowIso } from '../util/timestamp.js';
import { wsPublisher } from '../ws/publisher.js';
import { fail } from './reboot-handoffs/policy.js';
export { expireRebootHandoffs } from './reboot-handoffs/binding.js';

export class RebootHandoffs {
  constructor(
    private readonly db: Database,
    private readonly keyring: Keyring,
  ) {}
  async prepare(sessionId: string, token: string, raw: unknown) {
    const runtime = ownerRuntimeFor(this.db);
    return prepareOwnedReboot(runtime, this.keyring, sessionId, token, raw);
  }
  async arm(sessionId: string, requestId: string) {
    const runtime = ownerRuntimeFor(this.db);
    const result = await armOwnedReboot(runtime, this.keyring, sessionId, requestId);
    wsPublisher.publish('agent_portal.sessions.changed', { session_id: sessionId });
    return result;
  }
  async status(sessionId: string) {
    const runtime = ownerRuntimeFor(this.db);
    runtime.assertOwner();
    return {
      handoffs: runtime.state
        .snapshot()
        .table('agentRebootHandoffs')
        .all()
        .filter((r) => r.oldSessionId === sessionId || r.newSessionId === sessionId)
        .map(ownedHandoffView),
    };
  }
  async restore(sessionId: string) {
    const runtime = ownerRuntimeFor(this.db);
    runtime.assertOwner();
    const state = runtime.state.snapshot(),
      r = state
        .table('agentRebootHandoffs')
        .all()
        .find((r) => r.newSessionId === sessionId);
    if (!r) return { peer: [], portal: null };
    const peers = r.busMessageIds
      .map((id) => state.table('agentBusMessages').get(id))
      .filter((m) => m?.status === 'accepted' && m.leaseOwner === `session:${sessionId}`);
    const portal = r.portalMessageIds
      .map((id) => state.table('agentMessages').by('messageId', id)[0])
      .find((m) => m?.status === 'accepted' && m.sessionId === sessionId);
    return {
      request_id: r.id,
      peer: peers.map((m) => ({
        message_id: m!.id,
        claim_id: m!.claimId,
        work_kind: m!.workKind,
        kind: m!.kind,
      })),
      portal: portal
        ? { message_id: portal.messageId, lease_owner: portal.leaseOwner, upstream_id: portal.upstreamId }
        : null,
    };
  }
  async ready(hostId: number, requestId: string, bootId: string) {
    const runtime = ownerRuntimeFor(this.db);
    runtime.assertOwner();
    const state = runtime.state.snapshot(),
      r = state.table('agentRebootHandoffs').get(requestId);
    if (!r || r.hostId !== hostId) throw new NotFoundError('Reboot handoff not found');
    const old = state.table('agentSessions').get(r.oldSessionId);
    if (r.status !== 'armed' || r.expiresAt <= nowIso() || r.bootId === bootId || old?.closeRequestedAt)
      throw fail('Reboot handoff is not available for this boot');
    return ownedHandoffView(r);
  }
  async observe(hostId: number, requestId: string) {
    const runtime = ownerRuntimeFor(this.db);
    runtime.assertOwner();
    const state = runtime.state.snapshot(),
      r = state.table('agentRebootHandoffs').get(requestId);
    if (!r || r.hostId !== hostId) throw new NotFoundError('Reboot handoff not found');
    const session = state.table('agentSessions').get(r.newSessionId ?? r.oldSessionId),
      binding = state.table('hostDaemonPortalBindings').get(r.oldSessionId),
      remote = binding ? state.table('hostDaemonSessions').get(binding.daemonSessionId) : undefined;
    return {
      stop_requested:
        !session ||
        !!session.closeRequestedAt ||
        !!session.endedAt ||
        !!(remote && ['stopping', 'closed'].includes(remote.status)),
    };
  }
  async disarm(hostId: number, requestId: string) {
    const runtime = ownerRuntimeFor(this.db);
    return disarmOwnedReboot(runtime, hostId, requestId);
  }
  async finish(
    hostId: number,
    requestId: string,
    failed: boolean,
    report?: { status: string; summary: string },
  ) {
    const runtime = ownerRuntimeFor(this.db);
    return finishOwnedReboot(runtime, this.keyring, hostId, requestId, failed, report);
  }
}
