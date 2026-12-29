import { randomUUID } from 'node:crypto';
import { asc, eq, gt } from 'drizzle-orm';
import type { RouteContext } from '../../routes/index.js';
import type { OwnerStateSnapshot } from '../../control-plane/state/store.js';
import type { StateRow } from '../../control-plane/state/catalog.js';
import {
  mutateOwnerState,
  requireOwnerRuntime,
  type OwnerMutationContext,
} from '../../control-plane/state/runtime.js';
import { stageDelete, stageUpdate } from '../../control-plane/state/rows.js';
import {
  pendingWithInterest,
  subscribeAdmissionInterest,
} from '../../control-plane/state/admission-interest.js';
import type { EffectHandler } from '../../control-plane/outbox.js';
import { createOwnerWorker, type OwnerWorkObligation, type OwnerWorkResult } from '../../ops/owner-worker.js';
import { agentEvents, agentRoomChanges, companionDevices, companionNotifications } from '../../db/schema.js';
import { ROOM_CHANGE_HEAD_SETTING } from '../../control-plane/state/room-heads.js';
import { createAgentMessagingService } from '../agent-messaging.js';
import { AgentRoomChat } from '../agent-room-chat/index.js';
import { agentPushData, roomJobData, roomPushAllowed, roomPushCandidates, type RoomPushMode } from './room-push.js';
import { roleHasCapability } from '../../security/capabilities.js';
import { decrypt } from '../../security/secret-box.js';
import { isTruthyFlagValue } from '../settings.js';
import { PENDING_APPROVAL_TTL_MS, stalePendingReason } from '../insecure-window.js';
import { companionVisible } from './presence.js';
import { FcmTransport, FcmSendError } from './fcm.js';
import { decodeSummaryPayload, eventSummary, notificationKind } from './summary.js';
import { dependencyRevision } from '../../ops/schedule-obligations.js';
import {
  QUOTA_PUSH_PREFIX,
  coversQuotaWindow,
  quotaAlerts,
  quotaJobExpiresAt,
  quotaPushAllowed,
  quotaPushData,
  quotaSourceKey,
} from './quota-push.js';
import { BANKED_PUSH_KIND, bankedAlerts, bankedPushData, bankedSourceKey } from './banked-push.js';
import { EARLY_RESET_PUSH_KIND, earlyResetAlerts, earlyResetPushData, earlyResetSourceKey } from './early-reset-push.js';
import { LOGIN_PUSH_KIND, LOGIN_PUSH_PROTOCOL, LOGIN_PUSH_TTL_MS, brokenLogins, endingLogins, loginPushData, loginPushRevision, loginSourceKey } from './login-push.js';
import { earlyResetKey } from '../quota-reset-early.js';
import { sha256Hex } from '../../security/hash.js';

const TABLES = [
  'companionDevices',
  'companionReads',
  'companionPairings',
  'companionNotifications',
  'companionFollows',
  'companionDaemonFollows',
  'companionRoomPrefs',
  'agentRoomReads',
  'adminUsers',
  'insecureAuthRequests',
  'agentSessions',
  'agentPrompts',
  'agentChatNotices',
  'hostDaemonPortalBindings',
  'hostDaemonSessions',
  'hosts',
  'versions',
  'providerAccounts',
  'authPayloads',
  'grokAuthRefreshState',
  'kimiAuthRefreshState',
  'chatgptUsageSnapshots',
  'claudeUsageSnapshots',
  'grokUsageSnapshots',
  'kimiUsageSnapshots',
] as const;
/** Quota obligations re-run when an account or a usage snapshot changes (not on every setting write). */
const QUOTA_TABLES = ['providerAccounts', 'chatgptUsageSnapshots', 'claudeUsageSnapshots', 'grokUsageSnapshots', 'kimiUsageSnapshots', 'providerBankedResets'] as const;
type Device = Readonly<StateRow<'companionDevices'>>;
/** Off-schedule reset records live in `versions`; their detection times wake the quota scan. */
const earlyRevision = (snapshot: OwnerStateSnapshot) =>
  snapshot.table('providerAccounts').all().map((a) => snapshot.setting(earlyResetKey(a.id))?.length ?? 0).join('.');
type Job = Readonly<StateRow<'companionNotifications'>>;
type Snapshot = OwnerStateSnapshot;
type ResolvedRef = 'approval' | 'prompt' | 'notice';
/** Source jobs whose push may be on a screen: a `resolved` push clears it there. */
const SHOWN_STATES = new Set(['sent', 'uncertain', 'outbox']);
const RESOLVED_KEY = /^resolved:(approval|prompt|notice):(.+)$/;
const pushProtocol = (d: Device) => Number(d.pushProtocol ?? 1);
/** Devices that render `banked_reset` and `quota_reset` pushes announce push protocol 3; older apps never receive them. */
export const BANKED_PUSH_PROTOCOL = 3;

/**
 * How an item left pending, or null while it is still pending (S4 `resolved`).
 * `observed` adds the polls of a waiting host, which only memory knows.
 */
export function itemResolution(
  snapshot: Snapshot,
  ref: ResolvedRef,
  itemId: string,
  fallbackAt: string,
  observed: <T extends { id: number; updatedAt: string }>(request: T) => T = (request) => request,
  now = Date.now(),
): { resolution: string; resolvedAt: string } | null {
  if (ref === 'approval') {
    const r = snapshot.table('insecureAuthRequests').get(Number(itemId));
    if (r?.status === 'pending' && !stalePendingReason(observed(r), now)) return null;
    const resolution = r?.status === 'approved' ? 'approved' : r?.status === 'denied' ? 'denied' : 'expired';
    return { resolution, resolvedAt: r?.resolvedAt ?? fallbackAt };
  }
  if (ref === 'prompt') {
    const p = snapshot.table('agentPrompts').get(itemId);
    if (p?.status === 'open') return null;
    return p?.status === 'answered'
      ? { resolution: 'answered', resolvedAt: p.answeredAt ?? fallbackAt }
      : { resolution: 'withdrawn', resolvedAt: p?.expiresAt ?? fallbackAt };
  }
  const n = snapshot.table('agentChatNotices').get(itemId);
  if (n && !n.resolvedAt) return null;
  return { resolution: 'handled', resolvedAt: n?.resolvedAt ?? fallbackAt };
}

/** Bounded answer labels for a question push: a JSON array of 1..3 labels, otherwise null. */
export function questionChoices(payload: Record<string, unknown>): string | null {
  const labels = Array.isArray(payload.choices)
    ? (payload.choices as Array<{ label?: unknown }>).map((c) => c?.label)
    : Array.isArray(payload.options)
      ? (payload.options as unknown[])
      : [];
  const clean = labels.filter((l): l is string => typeof l === 'string' && !!l.trim()).map((l) => Array.from(l).slice(0, 60).join(''));
  return clean.length >= 1 && clean.length <= 3 && clean.length === labels.length ? JSON.stringify(clean) : null;
}

/** A paired phone that takes pushes now; null for a revoked, expired or silenced one. */
export function pushDevice(snapshot: OwnerStateSnapshot, id: string): Device | undefined {
  const d = snapshot.table('companionDevices').get(id);
  const u = d && snapshot.table('adminUsers').get(d.userId);
  return d &&
    u?.active &&
    !d.revokedAt &&
    Date.parse(d.expiresAt) > Date.now() &&
    d.notifications &&
    d.pushTokenDigest
    ? d
    : undefined;
}
/** Whether this user may see the conversation: a session, or a daemon session of their own. */
export function conversationVisible(snapshot: OwnerStateSnapshot, target: string, userId: number, allBindings = false): boolean {
  if (!isTruthyFlagValue(snapshot.setting('agent_portal_enabled'))) return false;
  const bindings = snapshot.table('hostDaemonPortalBindings').by('daemonSessionId', target);
  if (bindings.length && snapshot.table('hostDaemonSessions').get(target)?.owner !== `admin:${userId}`)
    return false;
  // Shared reads belong to the logical conversation across native resumptions.
  const physical = bindings.length ? (allBindings ? bindings : bindings.slice(0, 1)).map(b => b.portalSessionId) : [target];
  return physical.some(id => {
    const session = snapshot.table('agentSessions').get(id);
    const host = session && snapshot.table('hosts').get(session.hostId);
    return !!session && !!host && !host.internalRole &&
      !isTruthyFlagValue(snapshot.setting(`${session.engine}_engine_disabled`)) &&
      (!session.endedAt || Date.parse(session.expiresAt ?? '') > Date.now() ||
        snapshot.table('agentChatNotices').all().some(n => n.sessionId === session.id && !n.resolvedAt));
  });
}
/** What this user's app calls the conversation of a session: their daemon session, or the session itself. */
export function conversationTarget(snapshot: OwnerStateSnapshot, sessionId: string, userId: number): string {
  const binding = snapshot.table('hostDaemonPortalBindings').get(sessionId);
  const remote = binding && snapshot.table('hostDaemonSessions').get(binding.daemonSessionId);
  return remote?.owner === `admin:${userId}` ? remote.id : sessionId;
}

/** Only actual source advancement and persisted business deadlines produce work. */
export class OwnerCompanionPush {
  readonly owner;
  readonly transport;
  private readonly rooms: AgentRoomChat;
  constructor(
    private readonly ctx: RouteContext,
    transport = new FcmTransport(ctx.env),
  ) {
    this.owner = requireOwnerRuntime(ctx.db);
    this.transport = transport;
    this.rooms = new AgentRoomChat(ctx.db, ctx.env, ctx.keyring, createAgentMessagingService(ctx.db, ctx.env, ctx.keyring));
  }
  private device(snapshot: OwnerStateSnapshot, id: string): Device | undefined {
    return pushDevice(snapshot, id);
  }
  private visible(snapshot: OwnerStateSnapshot, target: string, userId: number, allBindings = false): boolean {
    return conversationVisible(snapshot, target, userId, allBindings);
  }
  private eligible(snapshot: OwnerStateSnapshot, job: Job): Device | undefined {
    const d = this.device(snapshot, job.deviceId);
    if (!d || Date.parse(job.expiresAt) <= Date.now()) return;
    const user = snapshot.table('adminUsers').get(d.userId)!;
    if (job.kind === 'resolved') {
      const key = RESOLVED_KEY.exec(job.sourceKey);
      if (!key || pushProtocol(d) < 2) return;
      return roleHasCapability(user.accessLevel, key[1] === 'approval' ? 'hosts.activate_insecure' : 'agent_portal.reveal_transcript')
        ? d
        : undefined;
    }
    if (job.kind === 'question' && pushProtocol(d) < 2) return;
    if ((job.kind === BANKED_PUSH_KIND || job.kind === EARLY_RESET_PUSH_KIND) && pushProtocol(d) < BANKED_PUSH_PROTOCOL) return;
    if (job.kind === LOGIN_PUSH_KIND && pushProtocol(d) < LOGIN_PUSH_PROTOCOL) return;
    if (job.kind === 'quota' || job.kind === LOGIN_PUSH_KIND || job.kind === BANKED_PUSH_KIND || job.kind === EARLY_RESET_PUSH_KIND) {
      const account = snapshot.table('providerAccounts').get(Number(job.targetId));
      return quotaPushAllowed(user.accessLevel) && account && account.state !== 'removed' &&
        !isTruthyFlagValue(snapshot.setting(`${account.engine}_engine_disabled`))
        ? d
        : undefined;
    }
    if (job.kind === 'room' || job.kind === 'room_read') {
      if (!roomPushAllowed(user.accessLevel) || snapshot.setting('agent_messaging_enabled') !== '1') return;
      if (job.kind === 'room_read')
        return d.readSyncProtocol === 1 && snapshot.table('agentRoomReads').get([job.targetId, d.userId]) ? d : undefined;
      if (snapshot.table('companionRoomPrefs').get([d.id, job.targetId])?.mode === 'mute') return;
      return companionVisible(this.owner, d.id, job.targetId) ? undefined : d;
    }
    if (job.kind === 'approval') {
      const r = snapshot.table('insecureAuthRequests').get(Number(job.targetId));
      return roleHasCapability(user.accessLevel, 'hosts.activate_insecure') &&
        r?.status === 'pending' &&
        !stalePendingReason(pendingWithInterest(this.owner, r), Date.now())
        ? d
        : undefined;
    }
    if (
      !roleHasCapability(user.accessLevel, 'agent_portal.reveal_transcript') ||
      !this.visible(snapshot, job.targetId, d.userId, job.kind === 'read') ||
      (job.kind !== 'read' && companionVisible(this.owner, d.id, job.targetId))
    )
      return;
    if (
      job.kind === 'reply' &&
      !snapshot
        .table('companionFollows')
        .all()
        .some((f) => f.deviceId === d.id && f.sessionId === job.targetId) &&
      !snapshot
        .table('companionDaemonFollows')
        .all()
        .some((f) => f.deviceId === d.id && f.daemonSessionId === job.targetId)
    )
      return;
    const read = snapshot.table('companionReads').get([d.userId, job.targetId])?.readCursor ?? 0;
    if (job.kind === 'read' && (d.readSyncProtocol !== 1 || read <= 0)) return;
    if (job.kind === 'reply' && Number(/^event:(\d+)$/.exec(job.sourceKey)?.[1] ?? Infinity) <= read) return;
    const source = /^notice:([0-9a-f-]{36}):(important|critical|blocker)$/.exec(job.sourceKey);
    if (source) {
      const notice = snapshot.table('agentChatNotices').get(source[1]!);
      if (!notice || notice.resolvedAt || notice.severity !== source[2]) return;
    }
    return d;
  }
  obligations(snapshot: OwnerStateSnapshot): OwnerWorkObligation[] {
    const work: OwnerWorkObligation[] = [];
    for (const p of snapshot.table('companionPairings').all())
      work.push({ key: `pairing:${p.tokenHash}`, dueAt: Date.parse(p.expiresAt), revision: p.expiresAt });
    for (const j of snapshot.table('companionNotifications').all()) {
      work.push({
        key: `retention:${j.id}`,
        dueAt: Date.parse(j.expiresAt) + 86400_000,
        revision: j.expiresAt,
      });
      if (j.state === 'pending' && this.transport.configured)
        work.push({
          key: `send:${j.id}`,
          dueAt: Math.min(Date.parse(j.nextAttemptAt), Date.parse(j.expiresAt)),
          revision: JSON.stringify(j),
        });
    }
    if (!this.transport.configured) return work;
    const head = Number(snapshot.setting('owner_portal_event_id') ?? 0);
    const roomHead = Number(snapshot.setting(ROOM_CHANGE_HEAD_SETTING) ?? 0);
    const hasAccounts = snapshot.table('providerAccounts').all().some((a) => a.state !== 'removed' && !a.mergedIntoAccountId);
    let loginRevision: string | undefined;
    const jobsByDevice = new Map<string, Job[]>();
    for (const j of snapshot.table('companionNotifications').all())
      if (jobsByDevice.get(j.deviceId)?.push(j) === undefined) jobsByDevice.set(j.deviceId, [j]);
    const promptsByEvent = new Map<number, Readonly<StateRow<'agentPrompts'>>>();
    for (const p of snapshot.table('agentPrompts').all()) if (p.eventId) promptsByEvent.set(p.eventId, p);
    for (const d of snapshot.table('companionDevices').all())
      if (this.device(snapshot, d.id)) {
        if (d.eventCursor < head)
          work.push({ key: `events:${d.id}`, dueAt: 0, revision: `${d.eventCursor}:${head}` });
        const roomCursor = Number(d.roomChangeCursor ?? 0);
        if (roomCursor < roomHead)
          work.push({ key: `rooms:${d.id}`, dueAt: 0, revision: `${roomCursor}:${roomHead}` });
        const user = snapshot.table('adminUsers').get(d.userId)!;
        if (pushProtocol(d) >= 2) {
          const jobs = jobsByDevice.get(d.id) ?? [];
          const done = new Set(jobs.filter((j) => j.kind === 'resolved').map((j) => j.sourceKey));
          for (const j of jobs) {
            const item = this.resolvedSource(snapshot, j, user.accessLevel, promptsByEvent);
            if (item && !done.has(`resolved:${item.ref}:${item.itemId}`))
              work.push({ key: `resolved:${d.id}:${j.id}`, dueAt: 0, revision: `${item.ref}:${item.itemId}` });
          }
        }
        if (quotaPushAllowed(user.accessLevel) && hasAccounts)
          // Hourly as well: a banked reset nears its end, or the pace advises it, without a table change.
          work.push({ key: `quota:${d.id}`, dueAt: 0, revision: `${dependencyRevision(snapshot, QUOTA_TABLES)}:${Math.floor(Date.now() / 3_600_000)}:${earlyRevision(snapshot)}` });
        if (quotaPushAllowed(user.accessLevel) && hasAccounts && pushProtocol(d) >= LOGIN_PUSH_PROTOCOL)
          work.push({ key: `login:${d.id}`, dueAt: 0, revision: (loginRevision ??= loginPushRevision(snapshot)) });
        if (roleHasCapability(user.accessLevel, 'hosts.activate_insecure'))
          for (const raw of snapshot.table('insecureAuthRequests').all()) {
            const r = pendingWithInterest(this.owner, raw);
            if (
              r.status === 'pending' &&
              r.updatedAt !== r.requestedAt &&
              !stalePendingReason(r, Date.now()) &&
              !snapshot
                .table('companionNotifications')
                .all()
                .some((j) => j.deviceId === d.id && j.sourceKey === `approval:${r.id}`)
            )
              work.push({ key: `approval:${d.id}:${r.id}`, dueAt: 0, revision: r.updatedAt });
          }
      }
    return work;
  }
  private readonly observed = <T extends { id: number; updatedAt: string }>(request: T): T => pendingWithInterest(this.owner, request);
  /** The item a shown source job pushed, when it has left pending since. */
  private resolvedSource(
    snapshot: Snapshot,
    job: Job,
    accessLevel: string,
    promptsByEvent?: ReadonlyMap<number, Readonly<StateRow<'agentPrompts'>>>,
  ): { ref: ResolvedRef; itemId: string; targetId: string } | null {
    if (!SHOWN_STATES.has(job.state)) return null;
    let item: { ref: ResolvedRef; itemId: string; targetId: string } | null = null;
    const approval = /^approval:(\d+)$/.exec(job.sourceKey);
    const notice = /^notice:([0-9a-f-]{36}):/.exec(job.sourceKey);
    const event = /^event:(\d+)$/.exec(job.sourceKey);
    if (job.kind === 'approval' && approval) {
      const r = snapshot.table('insecureAuthRequests').get(Number(approval[1]));
      item = { ref: 'approval', itemId: approval[1]!, targetId: r ? String(r.hostId) : '' };
    } else if (notice) item = { ref: 'notice', itemId: notice[1]!, targetId: job.targetId };
    else if (event && ['reply', 'attention', 'question'].includes(job.kind)) {
      const eventId = Number(event[1]);
      const prompt = promptsByEvent
        ? promptsByEvent.get(eventId)
        : snapshot.table('agentPrompts').all().find((p) => p.eventId === eventId);
      if (prompt) item = { ref: 'prompt', itemId: prompt.id, targetId: job.targetId };
    }
    if (!item) return null;
    if (!roleHasCapability(accessLevel, item.ref === 'approval' ? 'hosts.activate_insecure' : 'agent_portal.reveal_transcript'))
      return null;
    return itemResolution(snapshot, item.ref, item.itemId, job.createdAt, this.observed) ? item : null;
  }
  private enqueue(
    c: OwnerMutationContext,
    d: Device,
    sourceKey: string,
    kind: string,
    targetId: string,
    expiresAt: string,
  ) {
    if (
      c.draft
        .table('companionNotifications')
        .all()
        .some((j) => j.deviceId === d.id && j.sourceKey === sourceKey)
    )
      return;
    const now = new Date().toISOString();
    const job = {
      id: randomUUID(),
      deviceId: d.id,
      sourceKey,
      kind,
      targetId,
      expiresAt,
      createdAt: now,
      nextAttemptAt: now,
      state: 'pending',
      attempts: 0,
    };
    c.draft.upsert('companionNotifications', job);
    c.write((tx) => tx.insert(companionNotifications).values(job));
  }
  async run(work: OwnerWorkObligation): Promise<OwnerWorkResult> {
    await mutateOwnerState(this.owner, {
      kind: 'companion.push.prepare',
      payload: { key: work.key },
      prepare: async (c) => {
        const [kind, ...rest] = work.key.split(':');
        const id = rest.join(':');
        if (kind === 'pairing') {
          const p = c.snapshot.table('companionPairings').get(id);
          if (p && Date.parse(p.expiresAt) <= Date.now()) stageDelete(c, 'companionPairings', id);
          return null;
        }
        if (kind === 'retention') {
          const j = c.snapshot.table('companionNotifications').get(id);
          if (j && Date.parse(j.expiresAt) + 86400_000 <= Date.now())
            stageDelete(c, 'companionNotifications', id);
          return null;
        }
        if (kind === 'send') {
          const j = c.snapshot.table('companionNotifications').get(id);
          if (!j || j.state !== 'pending') return null;
          if (!this.eligible(c.snapshot, j)) {
            stageUpdate(c, 'companionNotifications', id, { state: 'canceled' });
            return null;
          }
          stageUpdate(c, 'companionNotifications', id, { state: 'outbox' });
          c.effect({
            id: randomUUID(),
            kind: 'companion.push',
            target: id,
            payload: { notificationId: id },
            availableAt: new Date().toISOString(),
          });
          return null;
        }
        const deviceId = rest[0]!;
        const d = this.device(c.snapshot, deviceId);
        if (!d) return null;
        if (kind === 'resolved') {
          const source = c.snapshot.table('companionNotifications').get(rest[1] ?? '');
          const user = c.snapshot.table('adminUsers').get(d.userId)!;
          const item = source && pushProtocol(d) >= 2 ? this.resolvedSource(c.snapshot, source, user.accessLevel) : null;
          // Outlive the source job, so retention never removes this one first and re-pushes.
          if (item)
            this.enqueue(c, d, `resolved:${item.ref}:${item.itemId}`, 'resolved', item.targetId,
              new Date(Math.max(Date.parse(source!.expiresAt) + 1000, Date.now() + 3600_000)).toISOString());
          return null;
        }
        if (kind === 'approval') {
          const raw = c.snapshot.table('insecureAuthRequests').get(Number(rest[1]));
          if (raw) {
            const r = pendingWithInterest(this.owner, raw);
            if (r.status === 'pending' && r.updatedAt !== r.requestedAt && !stalePendingReason(r, Date.now()))
              this.enqueue(
                c,
                d,
                `approval:${r.id}`,
                'approval',
                String(r.id),
                new Date(Date.parse(r.requestedAt) + 300_000).toISOString(),
              );
          }
          return null;
        }
        if (kind === 'quota') {
          const user = c.snapshot.table('adminUsers').get(d.userId)!;
          if (!quotaPushAllowed(user.accessLevel)) return null;
          const accounts = c.snapshot.table('providerAccounts').all().filter((a) => !a.mergedIntoAccountId);
          const existing = c.draft
            .table('companionNotifications')
            .all()
            .filter((j) => j.deviceId === d.id && j.sourceKey.startsWith(QUOTA_PUSH_PREFIX))
            .map((j) => j.sourceKey);
          for (const alert of await quotaAlerts(this.ctx.db, accounts)) {
            if (existing.some((key) => coversQuotaWindow(key, alert))) continue;
            this.enqueue(c, d, quotaSourceKey(alert), 'quota', String(alert.accountId), quotaJobExpiresAt(alert.resetsAt));
            existing.push(quotaSourceKey(alert));
          }
          // An app that cannot show the kind would spend its once-per-occasion key on nothing.
          if (pushProtocol(d) >= BANKED_PUSH_PROTOCOL) {
            for (const alert of await bankedAlerts(this.ctx.db, accounts))
              this.enqueue(c, d, bankedSourceKey(alert), BANKED_PUSH_KIND, String(alert.accountId), alert.expiresAt);
            for (const alert of await earlyResetAlerts(this.ctx.db, accounts))
              this.enqueue(c, d, earlyResetSourceKey(alert), EARLY_RESET_PUSH_KIND, String(alert.accountId), alert.expiresAt);
          }
          return null;
        }
        if (kind === 'login') {
          const user = c.snapshot.table('adminUsers').get(d.userId)!;
          if (!quotaPushAllowed(user.accessLevel) || pushProtocol(d) < LOGIN_PUSH_PROTOCOL) return null;
          for (const row of await brokenLogins(this.ctx.db, this.ctx.keyring)) {
            const account = c.snapshot.table('providerAccounts').get(row.id);
            if (account && !account.mergedIntoAccountId)
              this.enqueue(c, d, loginSourceKey(account), LOGIN_PUSH_KIND, String(account.id), new Date(Date.now() + LOGIN_PUSH_TTL_MS).toISOString());
          }
          for (const { row, sourceKey } of await endingLogins(this.ctx.db, this.ctx.keyring))
            this.enqueue(c, d, sourceKey, LOGIN_PUSH_KIND, String(row.id), row.refresh_expires_at!);
          return null;
        }
        if (kind === 'rooms') {
          const cursor = Number(d.roomChangeCursor ?? 0);
          const changes = await this.ctx.db
            .select()
            .from(agentRoomChanges)
            .where(gt(agentRoomChanges.seq, cursor))
            .orderBy(asc(agentRoomChanges.seq))
            .limit(250);
          if (!changes.length) {
            const head = Number(c.snapshot.setting(ROOM_CHANGE_HEAD_SETTING) ?? cursor);
            if (head > cursor) stageUpdate(c, 'companionDevices', d.id, { roomChangeCursor: head });
            return null;
          }
          const user = c.snapshot.table('adminUsers').get(d.userId)!;
          if (roomPushAllowed(user.accessLevel) && c.snapshot.setting('agent_messaging_enabled') === '1')
            for (const candidate of await roomPushCandidates(this.ctx.db, this.ctx.keyring, changes, {
              operator: { key: `admin:${user.id}`, name: user.name },
              mode: (roomId) =>
                (c.snapshot.table('companionRoomPrefs').get([d.id, roomId])?.mode as RoomPushMode | undefined) ??
                'default',
              suppressed: (roomId) => companionVisible(this.owner, d.id, roomId),
            }))
              this.enqueue(c, d, candidate.sourceKey, 'room', candidate.roomId, candidate.expiresAt);
          stageUpdate(c, 'companionDevices', d.id, { roomChangeCursor: changes.at(-1)!.seq });
          return null;
        }
        const events = await this.ctx.db
          .select()
          .from(agentEvents)
          .where(gt(agentEvents.id, d.eventCursor))
          .orderBy(asc(agentEvents.id))
          .limit(250);
        if (!events.length) {
          stageUpdate(c, 'companionDevices', d.id, {
            eventCursor: Number(c.snapshot.setting('owner_portal_event_id') ?? d.eventCursor),
          });
          return null;
        }
        const user = c.snapshot.table('adminUsers').get(d.userId)!;
        for (const event of events) {
          if (
            !roleHasCapability(user.accessLevel, 'agent_portal.reveal_transcript') ||
            !this.visible(c.snapshot, event.sessionId, user.id)
          )
            continue;
          const target = conversationTarget(c.snapshot, event.sessionId, user.id);
          const follows =
            c.snapshot
              .table('companionFollows')
              .all()
              .some((f) => f.deviceId === d.id && f.sessionId === target) ||
            c.snapshot
              .table('companionDaemonFollows')
              .all()
              .some((f) => f.deviceId === d.id && f.daemonSessionId === target);
          const payload = decodeSummaryPayload(event.payloadEnc, this.ctx),
            notification = notificationKind(event.eventType, follows, payload, pushProtocol(d));
          if (
            !notification ||
            Date.parse(event.createdAt) < Date.now() - 3600_000 ||
            companionVisible(this.owner, d.id, target)
          )
            continue;
          this.enqueue(
            c,
            d,
            payload.notice_id && payload.severity
              ? `notice:${String(payload.notice_id)}:${String(payload.severity)}`
              : `event:${event.id}`,
            notification,
            target,
            new Date(Date.parse(event.createdAt) + 3600_000).toISOString(),
          );
        }
        stageUpdate(c, 'companionDevices', d.id, { eventCursor: events.at(-1)!.id });
        return null;
      },
    });
    // A quota or login obligation is keyed by the revision of its tables, which running it never changes (a
    // new alert only enqueues a notification), so it can only be observed. Returning void made the
    // worker throw "completed without retiring" and retry every 30 s for every device, forever.
    if (work.key.startsWith('quota:') || work.key.startsWith('login:')) return { observed: true };
  }
  effect: EffectHandler = async ({ target }) => {
    let snapshot = this.owner.state.snapshot();
    let job = snapshot.table('companionNotifications').get(target);
    if (!job || job.state !== 'outbox') return { status: 'delivered' };
    const device = this.eligible(snapshot, job);
    const finish = async (state: string, invalidDigest?: string) => {
      await mutateOwnerState(this.owner, {
        kind: 'companion.push.finish',
        payload: { id: target, state },
        prepare: (c) => {
          if (c.snapshot.table('companionNotifications').get(target)?.state === 'outbox')
            stageUpdate(c, 'companionNotifications', target, { state });
          if (
            invalidDigest &&
            c.snapshot.table('companionDevices').get(job!.deviceId)?.pushTokenDigest === invalidDigest
          )
            stageUpdate(c, 'companionDevices', job!.deviceId, { fcmTokenEnc: null });
          return null;
        },
      });
    };
    if (!device) {
      await finish('canceled');
      return { status: 'delivered' };
    }
    if (job.attempts >= 8) {
      await finish('failed');
      return { status: 'delivered' };
    }
    await mutateOwnerState(this.owner, {
      kind: 'companion.push.attempt',
      payload: { id: target },
      prepare: (c) => {
        const current = c.snapshot.table('companionNotifications').get(target);
        if (current?.state === 'outbox')
          stageUpdate(c, 'companionNotifications', target, { attempts: current.attempts + 1 });
        return null;
      },
    });
    const [cold] = await this.ctx.db
      .select({ token: companionDevices.fcmTokenEnc })
      .from(companionDevices)
      .where(eq(companionDevices.id, device.id));
    if (!cold?.token) {
      await finish('canceled');
      return { status: 'delivered' };
    }
    const digest = sha256Hex(cold.token);
    const data: Record<string, string> = {
      notification_id: job.id,
      device_id: job.deviceId,
      kind: job.kind,
      target_id: job.targetId,
    };
    if (job.kind === 'quota') {
      const quota = await quotaPushData(this.ctx.db, job, snapshot.table('providerAccounts').get(Number(job.targetId)));
      if (!quota) {
        await finish('canceled');
        return { status: 'delivered' };
      }
      Object.assign(data, quota);
    } else if (job.kind === BANKED_PUSH_KIND) {
      const banked = await bankedPushData(this.ctx.db, job, snapshot.table('providerAccounts').get(Number(job.targetId)));
      if (!banked) {
        await finish('canceled');
        return { status: 'delivered' };
      }
      Object.assign(data, banked);
    } else if (job.kind === EARLY_RESET_PUSH_KIND) {
      const early = await earlyResetPushData(this.ctx.db, job, snapshot.table('providerAccounts').get(Number(job.targetId)));
      if (!early) {
        await finish('canceled');
        return { status: 'delivered' };
      }
      Object.assign(data, early);
    } else if (job.kind === LOGIN_PUSH_KIND) {
      const login = await loginPushData(this.ctx.db, this.ctx.keyring, job, snapshot.table('providerAccounts').get(Number(job.targetId)));
      if (!login) {
        await finish('canceled');
        return { status: 'delivered' };
      }
      Object.assign(data, login);
    } else if (job.kind === 'room') {
      const room = await roomJobData(this.ctx.db, this.ctx.keyring, this.rooms, job);
      if (!room) {
        await finish('canceled');
        return { status: 'delivered' };
      }
      Object.assign(data, room);
    } else if (job.kind === 'room_read') {
      Object.assign(data, {
        room_id: job.targetId,
        conversation_key: `room:${job.targetId}`,
        read_at: snapshot.table('agentRoomReads').get([job.targetId, device.userId])?.readAt ?? '',
      });
    } else if (job.kind === 'read') {
      data.event_cursor = String(snapshot.table('companionReads').get([device.userId, job.targetId])?.readCursor ?? 0);
    } else if (job.kind === 'resolved') {
      const key = RESOLVED_KEY.exec(job.sourceKey);
      const resolved = key && itemResolution(snapshot, key[1] as ResolvedRef, key[2]!, job.createdAt, this.observed);
      if (!key || !resolved) {
        await finish('canceled');
        return { status: 'delivered' };
      }
      Object.assign(data, { ref: key[1]!, item_id: key[2]!, resolution: resolved.resolution, resolved_at: resolved.resolvedAt });
    } else if (job.kind === 'approval') {
      // Extra keys for the 1.0 approval sheet; older APKs ignore them.
      const r = snapshot.table('insecureAuthRequests').get(Number(job.targetId));
      const requested = r ? Date.parse(r.requestedAt) : NaN;
      if (r)
        Object.assign(data, {
          fqdn: snapshot.table('hosts').get(r.hostId)?.fqdn ?? '',
          request_ip: r.requestIp ?? '',
          engine: r.engine,
          requested_at: r.requestedAt,
          expires_at: Number.isFinite(requested) ? new Date(requested + PENDING_APPROVAL_TTL_MS).toISOString() : '',
        });
    } else {
      const source = /^notice:([0-9a-f-]{36}):/.exec(job.sourceKey),
        notice = source ? snapshot.table('agentChatNotices').get(source[1]!) : undefined;
      const eventId = notice?.eventId ?? Number(/^event:(\d+)$/.exec(job.sourceKey)?.[1]);
      const [event] = eventId
        ? await this.ctx.db.select().from(agentEvents).where(eq(agentEvents.id, eventId))
        : [];
      if (
        !event ||
        (event.sessionId !== job.targetId &&
          !snapshot
            .table('hostDaemonPortalBindings')
            .all()
            .some((b) => b.portalSessionId === event.sessionId && b.daemonSessionId === job!.targetId))
      ) {
        await finish('canceled');
        return { status: 'delivered' };
      }
      const payload = decodeSummaryPayload(event.payloadEnc, this.ctx);
      data.summary = eventSummary(event.eventType, payload);
      data.event_cursor = String(event.id);
      const session = snapshot.table('agentSessions').get(event.sessionId);
      Object.assign(
        data,
        agentPushData({
          targetId: job.targetId,
          agentName: session?.launchName ?? null,
          engine: session?.engine ?? null,
          eventId: event.id,
          createdAt: event.createdAt,
          eventType: event.eventType,
          payload,
        }),
      );
      const prompt = data.prompt_id ? snapshot.table('agentPrompts').get(data.prompt_id) : undefined;
      if (prompt) data.prompt_version = String(prompt.version);
      const choices = data.prompt_id ? questionChoices(payload) : null;
      if (choices) data.choices = choices;
      if (notice) {
        data.notice_id = notice.id;
        data.severity = notice.severity;
      }
    }
    // No await remains between authority revalidation and entering the transport.
    snapshot = this.owner.state.snapshot();
    job = snapshot.table('companionNotifications').get(target);
    const fresh = job && this.eligible(snapshot, job);
    if (!job || !fresh || fresh.pushTokenDigest !== digest) {
      await finish('canceled');
      return { status: 'delivered' };
    }
    try {
      const result = await this.transport.send(
        decrypt(cold.token, this.ctx.keyring),
        data,
        Math.floor((Date.parse(job.expiresAt) - Date.now()) / 1000),
        () => {
          this.owner.assertOwner();
          const current = this.owner.state.snapshot();
          const currentJob = current.table('companionNotifications').get(target);
          if (!currentJob || this.eligible(current, currentJob)?.pushTokenDigest !== digest)
            throw new Error('Companion push authority changed');
        },
      );
      await finish(result === 'sent' ? 'sent' : 'canceled', result === 'invalid' ? digest : undefined);
      return { status: 'delivered' };
    } catch (error) {
      if (error instanceof FcmSendError && error.definitelyNotSent)
        return { status: 'retry', afterMs: 30_000 };
      await finish('uncertain');
      return { status: 'uncertain' };
    }
  };
  start(error: (error: unknown) => void) {
    return createOwnerWorker(this.owner, {
      name: 'companion-push',
      tables: TABLES,
      select: (s) => this.obligations(s),
      run: (w) => this.run(w),
      subscribe: (wake) => subscribeAdmissionInterest(this.owner, wake),
      error,
    });
  }
}
export function createCompanionEffectHandlers(ctx: RouteContext): Map<string, EffectHandler> {
  const push = new OwnerCompanionPush(ctx);
  return new Map([['companion.push', push.effect]]);
}
