/**
 * The console's read of the Fleet Advisor: container health, every advisor
 * session of the fleet and, behind the transcript capability, each turn's
 * question and answer. Callers keep their own `advisor_status`; this slice is
 * operator-only and never changes what an agent sees.
 */
import { inArray } from 'drizzle-orm';
import { z } from 'zod';
import type { RouteContext } from '../../routes/index.js';
import { advisorTurns } from '../../db/schema.js';
import { NotFoundError } from '../../http/errors.js';
import { decrypt } from '../../security/secret-box.js';
import { ownerRuntimeFor } from '../../control-plane/state/runtime.js';
import type { StateRow } from '../../control-plane/state/catalog.js';
import type { OwnerStateSnapshot } from '../../control-plane/state/store.js';
import { ownerPresence } from '../../control-plane/presence.js';
import { DaemonOperations } from '../../control-plane/streams/daemon-operations.js';
import { advisorHost } from '../internal-hosts.js';
import { advisorViewStatus } from '../advisor-startup.js';

/** What this slice borrows back from `AdvisorService`. */
export interface AdvisorAdminCore {
  availability(): Promise<{ enabled: boolean; reason: string; default: { engine: string; model: string } | null; models: { engine: string; model: string; tier: number | null }[]; host_id: number | null }>;
  guidance(): Promise<{ enabled: boolean; reason: string }>;
  sessionView(row: StateRow<'advisorSessions'>): Promise<Record<string, unknown>>;
}

const LIST_LIMIT = 200;
export const advisorSessionsQuery = z
  .object({
    status: z.enum(['active', 'open', 'starting', 'failed', 'closed']).optional(),
    caller: z.string().trim().min(1).max(96).optional(),
    since: z.iso.datetime({ offset: true }).optional(),
  })
  .strict();

const ACTIVE = new Set(['starting', 'open']);

function caller(snapshot: OwnerStateSnapshot, addressId: string) {
  const address = snapshot.table('agentBusAddresses').get(addressId);
  const host = address ? snapshot.table('hosts').get(address.hostId) : undefined;
  return {
    address_id: addressId,
    name: address?.displayAlias ?? address?.launchName ?? null,
    engine: address?.engine ?? null,
    host: host?.fqdn ?? null,
  };
}

function seconds(from: string, to: string | null) {
  const start = Date.parse(from), end = to ? Date.parse(to) : Date.now();
  return Number.isFinite(start) && Number.isFinite(end) ? Math.max(0, Math.round((end - start) / 1000)) : null;
}

export class AdvisorAdmin {
  constructor(private readonly ctx: RouteContext, private readonly core: AdvisorAdminCore) {}

  private snapshot() {
    const owner = ownerRuntimeFor(this.ctx.db);
    owner.assertOwner();
    return { owner, snapshot: owner.state.snapshot() };
  }

  async health() {
    const [availability, guidance, host] = await Promise.all([this.core.availability(), this.core.guidance(), advisorHost(this.ctx.db)]);
    const { owner, snapshot } = this.snapshot();
    const daemon = host ? snapshot.daemons.get(host.id) : undefined;
    const runtime = daemon?.runtime ?? null;
    const sessions = host ? snapshot.table('hostDaemonSessions').by('hostId', host.id) : [];
    const advisors = snapshot.table('advisorSessions').all();
    const day = Date.now() - 24 * 3600_000;
    const recent = advisors.filter((row) => Date.parse(row.createdAt) >= day);
    return {
      host: host ? { id: host.id, fqdn: host.fqdn, engines: host.engines } : null,
      daemon: daemon
        ? {
            enabled: daemon.settings.enabled,
            connected: Boolean(runtime?.connected && host && ownerPresence(owner).hasDaemon(host.id, runtime.instance_id)),
            version: runtime?.version ?? null,
            engines: runtime?.engines ?? [],
            effort_version: runtime?.effort_version ?? 0,
            connected_at: runtime?.heartbeat_at ?? null,
            error: runtime?.error ?? null,
            max_parallel: daemon.settings.max_parallel,
            idle_minutes: daemon.settings.idle_minutes,
            busy: sessions.filter((s) => ['queued', 'running', 'stopping'].includes(s.status)).length,
            open: sessions.filter((s) => !['closed', 'failed', 'unknown'].includes(s.status)).length,
          }
        : null,
      availability: { enabled: availability.enabled, reason: availability.reason, default: availability.default, models: availability.models },
      guidance,
      last_24h: {
        opened: recent.length,
        failed: recent.filter((row) => row.status === 'failed').length,
        turns: recent.reduce((sum, row) => sum + row.turns, 0),
      },
    };
  }

  async sessions(query: unknown) {
    const filter = advisorSessionsQuery.parse(query ?? {});
    const { snapshot } = this.snapshot();
    const since = filter.since ? Date.parse(filter.since) : null;
    const needle = filter.caller?.toLowerCase();
    const rows = snapshot
      .table('advisorSessions')
      .all()
      .filter((row) => since === null || Date.parse(row.createdAt) >= since)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const out = [];
    let truncated = false;
    for (const row of rows) {
      const daemon = snapshot.table('hostDaemonSessions').get(row.daemonSessionId);
      const status = advisorViewStatus(row.status, daemon);
      if (filter.status && (filter.status === 'active' ? !ACTIVE.has(status) : status !== filter.status)) continue;
      const who = caller(snapshot, row.callerAddressId);
      if (needle && !`${who.name ?? ''} ${who.host ?? ''} ${row.callerAddressId}`.toLowerCase().includes(needle)) continue;
      if (out.length >= LIST_LIMIT) {
        truncated = true;
        break;
      }
      const turns = [...snapshot.table('advisorTurns').by('advisorSessionId', row.id)].sort((a, b) => b.turn - a.turn);
      out.push({
        advisor_session_id: row.id,
        caller: who,
        kind: row.kind,
        status,
        busy: daemon ? ['queued', 'running', 'stopping'].includes(daemon.status) : false,
        engine: row.engine ?? daemon?.engine ?? null,
        model: row.model ?? daemon?.model ?? null,
        effort: row.effort ?? null,
        turns: row.turns,
        verdict: turns.find((turn) => turn.verdict)?.verdict ?? null,
        close_reason: row.closeReason,
        created_at: row.createdAt,
        closed_at: row.closedAt,
        duration_seconds: seconds(row.createdAt, row.closedAt),
      });
    }
    return { sessions: out, truncated };
  }

  async session(id: string) {
    const { snapshot } = this.snapshot();
    const row = snapshot.table('advisorSessions').get(id);
    if (!row) throw new NotFoundError('Advisor session not found');
    const hot = [...snapshot.table('advisorTurns').by('advisorSessionId', id)].sort((a, b) => a.turn - b.turn);
    const cold = hot.length
      ? await this.ctx.db
          .select({ id: advisorTurns.id, questionEnc: advisorTurns.questionEnc, replyEnc: advisorTurns.replyEnc })
          .from(advisorTurns)
          .where(inArray(advisorTurns.id, hot.map((turn) => turn.id)))
      : [];
    const bodies = new Map(cold.map((turn) => [turn.id, turn]));
    const open = (value: string | null | undefined) => (value ? decrypt(value, this.ctx.keyring) : null);
    return {
      ...(await this.core.sessionView(row)),
      caller: caller(snapshot, row.callerAddressId),
      duration_seconds: seconds(row.createdAt, row.closedAt),
      turn_log: hot.map((turn) => {
        let diagnostic: unknown = null;
        try {
          diagnostic = turn.diagnostic ? JSON.parse(turn.diagnostic) : null;
        } catch { /* A truncated diagnostic stays hidden. */ }
        return {
          turn: turn.turn,
          kind: turn.kind,
          model: turn.model,
          effort: turn.effort,
          status: turn.status,
          verdict: turn.verdict,
          diagnostic,
          question: open(bodies.get(turn.id)?.questionEnc),
          reply: open(bodies.get(turn.id)?.replyEnc),
          started_at: turn.startedAt,
          finished_at: turn.finishedAt,
          duration_seconds: turn.finishedAt ? seconds(turn.startedAt, turn.finishedAt) : null,
        };
      }),
    };
  }

  /** Stop an advisor from the console; its caller is told (`closed|failed reason=stopped`). A failed one stays failed, silently. */
  async close(id: string, actor: string) {
    const { owner, snapshot } = this.snapshot();
    const row = snapshot.table('advisorSessions').get(id);
    if (!row) throw new NotFoundError('Advisor session not found');
    if (row.status !== 'closed') await new DaemonOperations(this.ctx, owner).stop(row.daemonSessionId, undefined, undefined, actor);
    return this.session(id);
  }
}
