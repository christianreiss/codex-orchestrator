/**
 * Deleting a project deletes its boards (card #3 P5): every `board_*` row of
 * the project, inside the project delete's one owner command. The board events
 * go with the project's `coord_project_events`. Exports are kept: they expire
 * after seven days like every export, and the expiry sweep removes their files.
 */
import { eq, inArray } from 'drizzle-orm';
import type { OwnerMutationContext } from '../../control-plane/state/runtime.js';
import {
  boardAnswerHandling,
  boardBoards,
  boardCardDeps,
  boardCards,
  boardColumns,
  boardComments,
  boardEvidence,
  boardImports,
  boardLabels,
  boardLeases,
  boardMessageReads,
  boardQuestionMessages,
  boardQuestionRecipients,
  boardQuestions,
} from '../../db/schema.js';

export function stageBoardDelete(ctx: OwnerMutationContext, projectId: number): void {
  const view = ctx.draft;
  const boards = view.table('boardBoards').by('projectId', projectId);
  const boardIds = boards.map((row) => row.id);
  const questions = view.table('boardQuestions').by('projectId', projectId);
  const questionIds = questions.map((row) => row.id);
  const messages = questionIds.flatMap((id) => view.table('boardQuestionMessages').by('questionId', id));
  const messageIds = messages.map((row) => row.id);
  for (const message of messages) {
    for (const read of view.table('boardMessageReads').by('messageId', message.id)) view.removeRow('boardMessageReads', read);
    for (const handling of view.table('boardAnswerHandling').by('messageId', message.id)) view.removeRow('boardAnswerHandling', handling);
    view.removeRow('boardQuestionMessages', message);
  }
  for (const id of questionIds) for (const row of view.table('boardQuestionRecipients').by('questionId', id)) view.removeRow('boardQuestionRecipients', row);
  for (const row of questions) view.removeRow('boardQuestions', row);
  for (const boardId of boardIds) {
    for (const table of ['boardLabels', 'boardLeases', 'boardEvidence', 'boardComments', 'boardColumns', 'boardCards'] as const)
      for (const row of view.table(table).by('boardId', boardId)) view.removeRow(table, row as never);
  }
  for (const row of view.table('boardCardDeps').by('projectId', projectId)) view.removeRow('boardCardDeps', row);
  for (const row of view.table('boardImports').by('projectId', projectId)) view.removeRow('boardImports', row);
  for (const row of boards) view.removeRow('boardBoards', row);
  ctx.write(async (tx) => {
    if (messageIds.length) {
      await tx.delete(boardMessageReads).where(inArray(boardMessageReads.messageId, messageIds));
      await tx.delete(boardAnswerHandling).where(inArray(boardAnswerHandling.messageId, messageIds));
    }
    if (questionIds.length) {
      await tx.delete(boardQuestionMessages).where(inArray(boardQuestionMessages.questionId, questionIds));
      await tx.delete(boardQuestionRecipients).where(inArray(boardQuestionRecipients.questionId, questionIds));
    }
    await tx.delete(boardQuestions).where(eq(boardQuestions.projectId, projectId));
    if (boardIds.length) {
      for (const table of [boardLabels, boardLeases, boardEvidence, boardComments, boardColumns, boardCards])
        await tx.delete(table).where(inArray(table.boardId, boardIds));
    }
    await tx.delete(boardCardDeps).where(eq(boardCardDeps.projectId, projectId));
    await tx.delete(boardImports).where(eq(boardImports.projectId, projectId));
    await tx.delete(boardBoards).where(eq(boardBoards.projectId, projectId));
  });
}
