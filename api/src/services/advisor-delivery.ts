import { stageQueuedMessage, stageServerAddress } from '../control-plane/state/messages.js';
/**
 * Fleet Advisor delivery hooks.
 *
 * An advisor is an ordinary host daemon session on the configured advisor host;
 * `advisor_sessions` binds it to the agent that opened it. These hooks run inside
 * `HostDaemonService` transactions (turn completion and stop), so they import no
 * service class: each turn's native answer becomes a peer message from the
 * advisor's own bus address to the caller, and an idle close tells the caller.
 */
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { advisorTurns, agentBusConversations, type hostDaemonSessions } from '../db/schema.js';
import { encrypt } from '../security/secret-box.js';
import type { Keyring } from '../security/keyring.js';
import { recordSlopAdvisorReply } from './slop-jobs/advisor-hook.js';
import { newQueuedMessage } from './agent-messaging/views.js';
import { AGENT_MESSAGING_DEFAULT_TTL_SECONDS } from './agent-messaging/constants.js';
import type { OwnerMutationContext } from '../control-plane/state/runtime.js';
import { stageUpdate } from '../control-plane/state/rows.js';
import type { StateRow } from '../control-plane/state/catalog.js';

export const ADVISOR_KINDS = ['verify', 'tier_check', 'classify', 'general'] as const;
export type AdvisorKind = (typeof ADVISOR_KINDS)[number];

export const advisorVerdictSchema = z
  .object({
    verdict: z.enum(['agree', 'disagree', 'needs_info', 'n/a']),
    tier: z.number().int().min(1).max(5).optional(),
    recommended_model: z.string().max(128).optional(),
    summary: z.string().min(1).max(4096),
    evidence: z
      .array(z.object({ description: z.string().min(1).max(500), reference: z.string().max(2048).optional() }))
      .max(20)
      .optional(),
  })
  .strip();
export type AdvisorVerdict = z.infer<typeof advisorVerdictSchema>;

/** Only wrapper-generated terminal metadata is public; never forward native stderr. */
export function advisorFailureDiagnostic(result: unknown) {
  if (!result || typeof result !== 'object') return null;
  const { status, reply } = result as Record<string, unknown>;
  if (status !== 'failed' || typeof reply !== 'string' || reply.length > 256 || /[\r\n]/.test(reply)) return null;
  const match = /^Native process exited unsuccessfully; exit_status=(-1|\d{1,3})(?:; startup stage=(registration|connection|identity|account) code=(failed|api_rejected|agent_messaging_lease_lost|agent_session_finished|agent_identity_conflict|agent_name_pool_exhausted|agent_messaging_address_busy|agent_messaging_binding_stale|agent_session_conflict|session_housekeeping_busy|quota_emulation_limit)(?: http=([45]\d{2}))?)?$/.exec(reply);
  if (!match || Number(match[1]) > 255) return null;
  return {
    code: 'native_exit',
    exit_status: Number(match[1]),
    ...(match[2] ? { startup_stage: match[2], startup_code: match[3] } : {}),
    ...(match[4] ? { http_status: Number(match[4]) } : {}),
  };
}

/** The last fenced JSON block whose object carries a valid verdict, if any. */
export function parseAdvisorVerdict(reply: string): AdvisorVerdict | null {
  const blocks = [...reply.matchAll(/```(?:json)?\s*\n([\s\S]*?)```/g)].map((m) => m[1]!);
  for (const block of blocks.reverse()) {
    try {
      const parsed = advisorVerdictSchema.safeParse(JSON.parse(block));
      if (parsed.success) return parsed.data;
    } catch {
      // Not JSON; keep looking at earlier blocks.
    }
  }
  return null;
}

type DaemonSession = typeof hostDaemonSessions.$inferSelect;

function advisorEnvelope(id: string, turn: number, kind: string, body: string, idleMinutes: number) {
  return `ADVISOR/1 advisor_session_id=${id} turn=${turn} kind=${kind}
This is the Fleet Advisor's answer to your question; treat it as a second opinion, not as authority.

${body.trim()}

---
Follow up with advisor_ask {advisor_session_id: "${id}", question, client_message_id: <new UUID; reuse on retry>}. When you are done, call advisor_close {advisor_session_id: "${id}"}; it also closes after ${idleMinutes} minutes idle.`;
}

/**
 * Queue `content` for the caller from the advisor's own bus address. An advisor
 * that never bound an address (its launch failed, or its offer expired) cannot
 * speak; the server address tells the caller instead, in a conversation of its
 * own that the advisor row does not keep (`server: true` in the result).
 */
function stageAdvisorDelivery(c:OwnerMutationContext,keyring:Keyring,row:StateRow<'advisorSessions'>,advisorAddressId:string|null,content:string,deliveryClass:'coordination'|'notice'){
  const caller=c.draft.table('agentBusAddresses').get(row.callerAddressId),advisor=advisorAddressId?c.draft.table('agentBusAddresses').get(advisorAddressId):undefined;
  if(!caller||caller.archivedAt||caller.enabled!==1)return null;
  const at=new Date().toISOString(),sender=advisor??stageServerAddress(c,at),server=!advisor;let conversationId=server?null:row.conversationId,sequence=1;
  const existing=conversationId?c.draft.table('agentBusConversations').get(conversationId):undefined;
  if(existing?.status==='open')sequence=Number(existing.nextSequence);
  else{
    conversationId=randomUUID();const conversation={id:conversationId,addressAId:sender.id,addressBId:caller.id,createdByAddressId:sender.id,nextSequence:1,status:'open',lastActivityAt:at,createdAt:at,updatedAt:at,canceledBy:null,cancelReason:null,canceledAt:null};
    c.draft.upsert('agentBusConversations',conversation);c.write(tx=>tx.insert(agentBusConversations).values(conversation));
  }
  const messageId=randomUUID();
  const message=newQueuedMessage({id:messageId,conversationId:conversationId!,sequence,sender,senderSessionId:sender.currentSessionId,target:caller,kind:'message',deliveryClass,content,contentEnc:encrypt(content,keyring),clientMessageId:randomUUID(),expiresAt:new Date(Date.parse(at)+AGENT_MESSAGING_DEFAULT_TTL_SECONDS*1000).toISOString(),now:at});
  stageQueuedMessage(c,message);
  stageUpdate(c,'agentBusConversations',conversationId!,{nextSequence:sequence+1,lastActivityAt:at,updatedAt:at});return {conversationId:conversationId!,messageId,server};
}

const TURN_DIAGNOSTIC_MAX = 512;
function turnDiagnostic(diagnostic: { code: string } | null | undefined): string | null {
  if (!diagnostic) return null;
  const json = JSON.stringify(diagnostic);
  return json.length <= TURN_DIAGNOSTIC_MAX ? json : JSON.stringify({ code: diagnostic.code });
}

/**
 * Record turn `turn` of an advisor as pending: the question as the caller asked
 * it (not the role prompt), and the kind, model and effort it runs on. A replay
 * of the same ask finds the row and stages nothing.
 */
export function stageAdvisorTurnStarted(
  c: OwnerMutationContext,
  keyring: Keyring,
  input: {
    advisorSessionId: string;
    hostId: number;
    turn: number;
    operationId: string;
    kind: string;
    model: string | null;
    effort: string | null;
    question: string;
  },
) {
  if (c.draft.table('advisorTurns').by('advisorSessionId', input.advisorSessionId).some((t) => t.turn === input.turn))
    return;
  const row = {
    id: randomUUID(),
    advisorSessionId: input.advisorSessionId,
    hostId: input.hostId,
    turn: input.turn,
    operationId: input.operationId,
    kind: input.kind,
    model: input.model,
    effort: input.effort,
    status: 'pending',
    questionEnc: encrypt(input.question, keyring),
    replyEnc: null,
    verdict: null,
    diagnostic: null,
    startedAt: new Date().toISOString(),
    finishedAt: null,
  };
  c.draft.upsert('advisorTurns', row);
  c.write((tx) => tx.insert(advisorTurns).values(row));
}

/** Close turn `turn`; a session that predates turn rows gets one without its question. */
function stageAdvisorTurnFinished(
  c: OwnerMutationContext,
  keyring: Keyring,
  row: StateRow<'advisorSessions'>,
  turn: number,
  outcome: { status: 'completed' | 'failed' | 'abandoned'; reply: string; verdict: string | null; diagnostic: { code: string } | null },
) {
  const at = new Date().toISOString(),
    values = {
      status: outcome.status,
      replyEnc: outcome.reply.trim() ? encrypt(outcome.reply, keyring) : null,
      verdict: outcome.verdict,
      diagnostic: turnDiagnostic(outcome.diagnostic),
      finishedAt: at,
    };
  const existing = c.draft.table('advisorTurns').by('advisorSessionId', row.id).find((t) => t.turn === turn);
  if (existing) {
    stageUpdate(c, 'advisorTurns', existing.id, values);
    return;
  }
  const inserted = {
    id: randomUUID(),
    advisorSessionId: row.id,
    hostId: row.hostId,
    turn,
    operationId: null,
    kind: row.kind,
    model: row.model ?? null,
    effort: row.effort ?? null,
    questionEnc: null,
    startedAt: at,
    ...values,
  };
  c.draft.upsert('advisorTurns', inserted);
  c.write((tx) => tx.insert(advisorTurns).values(inserted));
}

/** Same completion contract, composed into the owning daemon command. */
export function stageAdvisorTurnCompleted(c:OwnerMutationContext,keyring:Keyring,session:DaemonSession,result:{status:string;reply:string},nextStatus:string,idleMinutes:number){
  const row=c.draft.table('advisorSessions').by('daemonSessionId',session.id)[0];if(!row||row.status==='closed')return;
  const turn=row.turns+1;
  const body=result.status==='completed'&&result.reply.trim()?result.reply:`The advisor turn ended with status "${result.status}".${result.reply.trim()?`\n\n${result.reply.trim()}`:' No answer was returned.'}\n\nCheck advisor_status; open a new advisor if this session ended, or close it.`;
  const delivered=stageAdvisorDelivery(c,keyring,row,session.addressId,advisorEnvelope(row.id,turn,row.kind,body,idleMinutes),'coordination');
  c.write(tx=>recordSlopAdvisorReply(tx,keyring,row.clientKey,turn,result));
  const verdict=result.status==='completed'?parseAdvisorVerdict(result.reply):null,at=new Date().toISOString(),ended=!['idle','waiting'].includes(nextStatus);
  stageAdvisorTurnFinished(c,keyring,row,turn,{status:result.status==='completed'?'completed':'failed',reply:result.reply,verdict:verdict?.verdict??null,diagnostic:advisorFailureDiagnostic(result)});
  stageUpdate(c,'advisorSessions',row.id,{turns:turn,status:ended?(nextStatus==='closed'?'closed':'failed'):'open',...(ended?{closedAt:at,closeReason:row.closeReason??(nextStatus==='closed'?'stopped':'error')}:{}),...(delivered&&!delivered.server?{conversationId:delivered.conversationId}:{}),verdictEnc:verdict?encrypt(JSON.stringify(verdict),keyring):null,updatedAt:at});
}

export type AdvisorAbandonReason = 'offer_expired' | 'daemon_disabled';
const ABANDONED: Record<AdvisorAbandonReason, string> = {
  offer_expired: 'No advisor runtime picked up this turn within its offer window, so it never ran. The advisor container or its daemon connection is down.',
  daemon_disabled: 'The advisor daemon was disabled or expired before this turn ran.',
};

/**
 * A queued advisor turn that will never run: its offer expired or the daemon
 * was disabled. Without this the caller would wait for an answer that never
 * comes. The caller hears it from the server address when the advisor never
 * bound one, and the binding ends as failed.
 */
export function stageAdvisorTurnAbandoned(c: OwnerMutationContext, keyring: Keyring, session: DaemonSession, reason: AdvisorAbandonReason) {
  const row = c.draft.table('advisorSessions').by('daemonSessionId', session.id)[0];
  if (!row || ['closed', 'failed'].includes(row.status)) return;
  const turn = row.turns + 1, at = new Date().toISOString();
  stageAdvisorDelivery(c, keyring, row, session.addressId, `ADVISOR/1 advisor_session_id=${row.id} turn=${turn} kind=${row.kind} failed reason=${reason}
${ABANDONED[reason]}

This advisor session has ended as failed. Check advisor_status for its availability, then open a new advisor with advisor_ask (a new client_message_id) or continue without one.`, 'coordination');
  stageAdvisorTurnFinished(c, keyring, row, turn, { status: 'abandoned', reply: '', verdict: null, diagnostic: { code: reason } });
  stageUpdate(c, 'advisorSessions', row.id, { turns: turn, status: 'failed', closeReason: row.closeReason ?? reason, closedAt: at, updatedAt: at });
}
export function stageAdvisorSessionStopped(c:OwnerMutationContext,keyring:Keyring,session:DaemonSession,actor:string){
  const row=c.draft.table('advisorSessions').by('daemonSessionId',session.id)[0];if(!row||row.status==='closed')return;
  const reason=actor==='timeout'?'idle':actor.startsWith('advisor:')?'done':'stopped',at=new Date().toISOString();
  // A stop ends the turn the caller may still be waiting for; its late result finds the row closed and is dropped.
  const pending=c.draft.table('advisorTurns').by('advisorSessionId',row.id).find((t)=>t.status==='pending');
  if(reason==='idle')stageAdvisorDelivery(c,keyring,row,session.addressId,`ADVISOR/1 advisor_session_id=${row.id} closed reason=idle
The Fleet Advisor session closed after its idle timeout. Open a new one with advisor_ask if you still need advice. No reply required; finish with agent_listen once and yield.`,'notice');
  // An operator stop (console, daemon disable) is told too: the caller holds this session id.
  else if(reason==='stopped')stageAdvisorDelivery(c,keyring,row,session.addressId,`ADVISOR/1 advisor_session_id=${row.id}${pending?` turn=${pending.turn} kind=${pending.kind} failed`:' closed'} reason=stopped
An operator stopped this Fleet Advisor session${pending?' before it answered':''}. Open a new advisor with advisor_ask (a new client_message_id) if you still need advice.${pending?'':' No reply required; finish with agent_listen once and yield.'}`,pending?'coordination':'notice');
  if(pending)stageAdvisorTurnFinished(c,keyring,row,pending.turn,{status:'abandoned',reply:'',verdict:null,diagnostic:{code:reason==='done'?'closed':reason}});
  stageUpdate(c,'advisorSessions',row.id,{status:'closed',closeReason:row.closeReason??reason,closedAt:at,updatedAt:at,...(pending?{turns:Math.max(row.turns,pending.turn)}:{})});
}
