/**
 * The plan journal. `seq` is allocated inside the owner command from
 * `plans.journal_seq`, so the cold insert needs no lookup; the head keeps the
 * last three lines for the brief.
 */
import type { PlanActor } from './contract.js';
import type { PlanWork } from './owner.js';
import { flat } from './brief.js';

export type JournalKind = 'note' | 'status' | 'decision' | 'ledger' | 'coordinator' | 'system';

export function stageJournal(
  work: PlanWork,
  planId: string,
  actor: PlanActor,
  entry: { kind: JournalKind; text: string; stepKey?: string | null },
): number {
  const plan = work.get('plans', planId);
  if (!plan) throw new Error('Journal entry for a missing plan');
  const seq = plan.journalSeq + 1;
  const text = flat(entry.text, 1000);
  const line = { seq, at: work.now, kind: entry.kind, step_key: entry.stepKey ?? null, text };
  const tail = [...((plan.journalTail ?? []) as Record<string, unknown>[]), line].slice(-3);
  work.patch('plans', planId, { journalSeq: seq, journalTail: tail });
  work.cold('planJournal', { planId, seq, at: work.now, actor: actor as unknown as Record<string, unknown>, stepKey: entry.stepKey ?? null, kind: entry.kind, text });
  return seq;
}
