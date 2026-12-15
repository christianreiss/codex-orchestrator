/**
 * Admin WebSocket events of the board (card #3 P5, design 4.5), published
 * after a write committed (never for a replay or a dry-run):
 *
 *   board.card.changed      {project, board_id, card_id, number, revision, change, changes}
 *                           one per card the write touched; `change` is the
 *                           first event type, `changes` all of them in order
 *   board.question.changed  {project, question_id, recipient_ids}
 *   board.inbox.changed     {principal_ids}: whose inbox a question change touched
 *   board.import.progress   the steps of an import run (see import-progress.ts)
 *
 * Owned-table changes also reach the console through `control_state.changed`;
 * these events name what changed so a view can refresh only that.
 */
import type { OwnerRuntime } from '../../control-plane/state/runtime.js';
import { wsPublisher } from '../../ws/publisher.js';
import { setBoardCommitListener, type CommittedBoardWrite } from './contract.js';
import type { ImportProgressEvent } from './import-progress.js';

export const BOARD_CARD_CHANGED = 'board.card.changed';
export const BOARD_QUESTION_CHANGED = 'board.question.changed';
export const BOARD_INBOX_CHANGED = 'board.inbox.changed';

type Publish = (type: string, payload: unknown) => void;

export function publishBoardWrite(runtime: OwnerRuntime, write: CommittedBoardWrite, publish: Publish = (type, payload) => wsPublisher.publish(type, payload)): void {
  if (!write.events.length) return;
  const snapshot = runtime.state.snapshot();
  const slugOf = (projectId: number) => snapshot.table('coordProjects').get(projectId)?.slug ?? null;
  const cards = new Map<string, { projectId: number; changes: string[] }>();
  const questions = new Map<string, number>();
  for (const event of write.events) {
    if (event.cardId) {
      const entry = cards.get(event.cardId) ?? { projectId: event.projectId, changes: [] };
      entry.changes.push(event.type);
      cards.set(event.cardId, entry);
    }
    const questionId = typeof event.data.question_id === 'string' ? event.data.question_id : null;
    if (questionId && event.type.startsWith('question.')) questions.set(questionId, event.projectId);
  }
  for (const [cardId, entry] of cards) {
    const card = snapshot.table('boardCards').get(cardId);
    publish(BOARD_CARD_CHANGED, {
      project: slugOf(entry.projectId),
      board_id: card?.boardId ?? null,
      card_id: cardId,
      number: card?.number ?? null,
      revision: card?.revision ?? null,
      change: entry.changes[0],
      changes: entry.changes,
    });
  }
  const touched = new Set<string>();
  for (const [questionId, projectId] of questions) {
    const question = snapshot.table('boardQuestions').get(questionId);
    const recipients = snapshot
      .table('boardQuestionRecipients')
      .by('questionId', questionId)
      .map((row) => row.recipientId)
      .sort();
    publish(BOARD_QUESTION_CHANGED, { project: slugOf(projectId), question_id: questionId, recipient_ids: recipients });
    for (const id of recipients) touched.add(id);
    if (question) touched.add(question.authorId);
  }
  if (touched.size) publish(BOARD_INBOX_CHANGED, { principal_ids: [...touched].sort() });
}

export function publishImportProgress(event: ImportProgressEvent): void {
  wsPublisher.publish('board.import.progress', event);
}

/** Registers the commit listener at boot; the returned function removes it. */
export function registerBoardEvents(runtime: OwnerRuntime): () => void {
  setBoardCommitListener((write) => publishBoardWrite(runtime, write));
  return () => setBoardCommitListener(null);
}
