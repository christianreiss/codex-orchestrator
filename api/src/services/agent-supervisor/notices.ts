import { randomUUID } from 'node:crypto';
import { inArray } from 'drizzle-orm';
import type { Database } from '../../db/client.js';
import {
  mutateOwnerState,
  requireOwnerRuntime,
  type OwnerMutationContext,
} from '../../control-plane/state/runtime.js';
import type { OwnerStateSnapshot } from '../../control-plane/state/store.js';
import { stageUpdate } from '../../control-plane/state/rows.js';
import { stagePortalEvent } from '../../control-plane/state/portal-events.js';
import { attentionOpen } from '../agent-activity.js';
import { adminAudit } from '../../control-plane/state/admin.js';
import { agentChatNotices } from '../../db/schema.js';
import { decrypt, encrypt } from '../../security/secret-box.js';
import type { Keyring } from '../../security/keyring.js';
import { WORK_LIVE } from './policy.js';

/** Caller commits the incident's terminal marker in the same transaction. */
export function stageSupervisorAttention(
  ctx: OwnerMutationContext,
  keyring: Keyring,
  input: { sessionId: string; target: string; taskKey: string; reason: string },
  at: string,
) {
  const noticeId = randomUUID();
  const payloadEnc = encrypt(
    JSON.stringify({
      notice_id: noticeId,
      severity: 'important',
      summary: `Task supervision needs attention: ${input.reason.replaceAll('_', ' ')}`,
      content: `${input.target}, task ${input.taskKey}: ${input.reason}. Automatic intervention has stopped. Inspect the retained native session and original work receipts before continuing.`,
      subject: { target: input.target, task_key: input.taskKey, reason: input.reason },
    }),
    keyring,
  );
  if (ctx.draft.table('agentSessions').has(input.sessionId)) {
    const event = stagePortalEvent(ctx, {
      sessionId: input.sessionId,
      clientEventId: noticeId,
      eventType: 'attention',
      source: 'server',
      payloadEnc,
      createdAt: at,
    });
    ctx.write(async (tx) => {
      const row = {
        id: noticeId,
        sessionId: input.sessionId,
        severity: 'important',
        payloadEnc,
        eventId: event.id,
        resolvedAt: null,
        createdAt: at,
      };
      await tx.insert(agentChatNotices).values(row);
      ctx.draft.upsert('agentChatNotices', row);
    });
  }
  adminAudit(
    ctx,
    'supervisor.attention',
    { target: input.target, reason: input.reason, task_key: input.taskKey },
    at,
  );
}

/** What a supervision notice reports: the agent, its task (or handoff edge) and the stop reason. */
export interface SupervisorNoticeSubject {
  addressId: string;
  taskKey: string;
  reason: string;
}

const LEGACY_CONTENT = /^agent:([0-9a-f-]{36}), task (.+): ([a-z_]+)\. Automatic intervention has stopped\./;

/** Reads the subject of a supervision notice; notices written before 2026-12-01 carry it only in `content`. */
export function supervisorNoticeSubject(payload: unknown): SupervisorNoticeSubject | null {
  const p = (payload ?? {}) as { subject?: { target?: unknown; task_key?: unknown; reason?: unknown }; content?: unknown };
  const s = p.subject;
  if (s && typeof s.target === 'string' && s.target.startsWith('agent:') && typeof s.task_key === 'string' && typeof s.reason === 'string')
    return { addressId: s.target.slice('agent:'.length), taskKey: s.task_key, reason: s.reason };
  const m = typeof p.content === 'string' ? LEGACY_CONTENT.exec(p.content) : null;
  return m ? { addressId: m[1]!, taskKey: m[2]!, reason: m[3]! } : null;
}

/**
 * Why a supervision notice no longer describes anything, or null while it still does.
 * It stays open only while the incident it reports is still in place: the handoff edge
 * it names still waits for attention, or the agent's work row still carries this task
 * with this escalation in a live state. An ended conversation alone settles nothing:
 * an escalation on it still guards the retained native session and its receipts.
 */
export function supervisorNoticeSettled(
  s: OwnerStateSnapshot,
  subject: SupervisorNoticeSubject,
): string | null {
  const edge = s.table('agentWorkDependencies').get(subject.taskKey);
  if (edge && edge.waiterAddressId === subject.addressId)
    return edge.status === 'attention' ? null : 'the handoff was answered';
  const work = s.table('agentWorkStates').get(subject.addressId);
  if (!work || work.taskKey !== subject.taskKey) return 'the agent moved on to other work';
  if (!WORK_LIVE.includes(work.state)) return 'the task finished';
  if (work.escalation !== subject.reason) return 'supervision of the task resumed';
  return null;
}

/** Subjects are immutable, so each notice body is decrypted once per process. */
const subjects = new Map<string, SupervisorNoticeSubject | null>();

/** Resolves every supervision notice whose incident is over, with a timeline entry naming why. */
export async function resolveSettledSupervisorNotices(db: Database, keyring: Keyring, at: string) {
  const owner = requireOwnerRuntime(db),
    snapshot = owner.state.snapshot();
  const open = snapshot.table('agentChatNotices').all().filter((n) => !n.resolvedAt);
  if (!open.length) return 0;
  const unread = open.filter((n) => !subjects.has(n.id)).map((n) => n.id);
  if (unread.length) {
    const rows = await db
      .select({ id: agentChatNotices.id, payloadEnc: agentChatNotices.payloadEnc })
      .from(agentChatNotices)
      .where(inArray(agentChatNotices.id, unread));
    for (const row of rows) {
      let payload: unknown = null;
      try {
        payload = JSON.parse(decrypt(row.payloadEnc, keyring));
      } catch {
        /* An unreadable body is never resolved automatically. */
      }
      subjects.set(row.id, supervisorNoticeSubject(payload));
    }
  }
  const settled = open.filter((n) => {
    const subject = subjects.get(n.id);
    return !!subject && supervisorNoticeSettled(snapshot, subject) !== null;
  });
  if (!settled.length) return 0;
  let resolved = 0;
  await mutateOwnerState(owner, {
    kind: 'supervisor.notices-settled',
    payload: { notices: settled.map((n) => n.id) },
    prepare(ctx) {
      const view = ctx.draft.view();
      for (const before of settled) {
        const current = ctx.draft.table('agentChatNotices').get(before.id),
          subject = subjects.get(before.id);
        if (!current || current.resolvedAt || !subject) continue;
        const why = supervisorNoticeSettled(view, subject);
        if (!why) continue;
        stageUpdate(ctx, 'agentChatNotices', current.id, { resolvedAt: at });
        // `attention_resolved` clears the session's attention cursor, so it would also
        // withdraw a later attention of the agent itself. Then only the notice resolves.
        const session = ctx.draft.table('agentSessions').get(current.sessionId);
        if (
          session &&
          attentionOpen(session) &&
          session.portalAttentionCursor !== current.eventId
        ) {
          resolved++;
          continue;
        }
        stagePortalEvent(ctx, {
          sessionId: current.sessionId,
          clientEventId: `supervisor:settled:${current.id}`,
          eventType: 'attention_resolved',
          source: 'server',
          payloadEnc: encrypt(
            JSON.stringify({ notice_id: current.id, summary: `Resolved automatically: ${why}.` }),
            keyring,
          ),
          createdAt: at,
        });
        resolved++;
      }
      return null;
    },
  });
  return resolved;
}
