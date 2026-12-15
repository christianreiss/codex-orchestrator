/**
 * The questions package's operations (P4): ask, answer (one, or a group with
 * its recommendations), reply, follow up, close or decide, edit, the thread
 * list, the personal inbox, read markers and answer handling.
 *
 * Every answer path calls the same `answerQuestion`: an MCP agent, the console
 * inbox (`question_reply`), and the agent portal, which runs `question_reply`
 * or `question_answer_group` with a portal actor (`boardActorFromAdmin(user,
 * 'portal')`). The message records the principal and that path.
 */
import type { Json } from '../../../control-plane/commands.js';
import { LIMITS } from '../constants.js';
import { fieldError, validation } from '../errors.js';
import { loadCard, projectBoard, projectBySlug, type BoardStateView } from '../model.js';
import {
  afterCursor,
  answerQuestion,
  answerQuestionGroup,
  askQuestion,
  closeQuestion,
  editQuestionMessage,
  followUpQuestion,
  loadQuestion,
  questionCursor,
  questionThreads,
  questionView,
  QUESTION_LIMITS,
} from '../questions/ask.js';
import { ANSWER_MODES, QUESTION_KINDS } from '../questions/blocking.js';
import { answerDecision, HANDLING_LIMITS, recordHandling } from '../questions/handling.js';
import { inbox, INBOX_LIMITS, markRead } from '../questions/inbox.js';
import { object, S, writeInput } from './schema.js';
import type { BoardOp } from './types.js';

const json = (value: unknown): Json => JSON.parse(JSON.stringify(value)) as Json;

const Q = {
  question_id: { type: 'string', description: 'The question id.' },
  body: { type: 'string', minLength: 1, maxLength: LIMITS.bodyMax },
  recipients: {
    type: 'array',
    items: { type: 'string', maxLength: 191 },
    minItems: 1,
    maxItems: LIMITS.recipientsMax,
    description: 'Stable principal ids from board_members_list: agent:<uuid> or admin:<id>.',
  },
  key: { type: 'string', pattern: '^[A-Za-z0-9._:-]{1,64}$' },
  revision: { type: 'integer', minimum: 1 },
} as const;

/** The project an optional slug names; undefined for every project. */
function optionalProject(view: BoardStateView, slug: unknown): number | undefined {
  return slug === undefined || slug === null ? undefined : projectBySlug(view, slug).id;
}

export const QUESTION_OPS: readonly BoardOp[] = [
  // ── reads ──
  {
    name: 'questions_list',
    kind: 'read',
    tier: 'read',
    surfaces: ['mcp', 'console'],
    title: 'Questions',
    description:
      'Question threads with recipient states, pending ids, outcome and the full messages with their handling. Filter by project, card, subject, batch, state or one question id. Reading marks nothing.',
    input: object({
      slug: S.slug,
      board: S.board,
      card: S.card,
      question_id: Q.question_id,
      subject_kind: { type: 'string', maxLength: 16 },
      subject_id: { type: 'string', maxLength: 64 },
      batch_key: Q.key,
      state: { type: 'string', enum: ['open', 'closed'] },
      cursor: { type: 'string' },
      limit: { type: 'integer', minimum: 1, maximum: 100 },
    }),
    async run(context, input) {
      const { view } = context;
      let candidates: readonly Awaited<ReturnType<typeof loadQuestion>>[];
      if (input.question_id !== undefined) candidates = [loadQuestion(view, input.question_id)];
      else if (input.card !== undefined) {
        const project = projectBySlug(view, input.slug);
        candidates = view.table('boardQuestions').by('cardId', loadCard(view, projectBoard(view, project.id, input.board), input.card).id);
      } else if (input.subject_id !== undefined) candidates = view.table('boardQuestions').by('subjectId', String(input.subject_id));
      else {
        const projectId = optionalProject(view, input.slug);
        candidates = projectId === undefined ? view.table('boardQuestions').all() : view.table('boardQuestions').by('projectId', projectId);
      }
      const projectId = optionalProject(view, input.slug);
      const after = afterCursor(input.cursor);
      const limit = Math.min(Math.max(Math.floor(typeof input.limit === 'number' ? input.limit : 50), 1), 100);
      const matching = candidates
        .filter((question) => {
          const project = view.table('coordProjects').get(question.projectId);
          if (!project || project.archivedAt) return input.question_id !== undefined;
          return (
            (projectId === undefined || question.projectId === projectId) &&
            (input.subject_kind === undefined || question.subjectKind === input.subject_kind) &&
            (input.batch_key === undefined || question.batchKey === input.batch_key) &&
            (input.state === undefined || question.state === input.state) &&
            (!after || after(question))
          );
        })
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
      const page = matching.slice(0, limit);
      const threads = await questionThreads(context.db, view, context.actor, page);
      return json({
        questions: page.map((question) => ({ ...questionView(view, context.actor, question), messages: threads.get(question.id) ?? [] })),
        next_cursor: matching.length > limit ? questionCursor(page[page.length - 1]!) : null,
      });
    },
  },
  {
    name: 'inbox_get',
    kind: 'read',
    tier: 'read',
    surfaces: ['mcp', 'console'],
    title: 'Inbox',
    description:
      'Your inbox: questions waiting for your answer, decisions addressed to you, new answers to your questions, and your open questions, with counts. A pure read: it marks nothing.',
    input: object({
      slug: S.slug,
      include_done: { type: 'boolean' },
      limit: { type: 'integer', minimum: 1, maximum: INBOX_LIMITS.pageMax },
    }),
    run: (context, input) =>
      json(inbox(context.view, context.actor, { projectId: optionalProject(context.view, input.slug), includeDone: input.include_done === true, limit: input.limit })),
  },
  // ── questions ──
  {
    name: 'question_ask',
    kind: 'write',
    tier: 'participate',
    surfaces: ['mcp', 'console'],
    title: 'Ask a question',
    description:
      'Asks people or agents a question about a card or the project (or a registered subject such as a plan decision). The card keeps its lane; it shows in the Questions lane until every recipient answered or the question is closed. A decision offers choices, optionally with a recommendation, and questions asked together share a batch_key.',
    input: writeInput(
      {
        slug: S.slug,
        board: S.board,
        card: S.card,
        subject_kind: { type: 'string', maxLength: 16, description: 'card (with card), project (the default without card), or a registered kind.' },
        subject_id: { type: 'string', maxLength: 64 },
        body: Q.body,
        recipient_ids: Q.recipients,
        kind: { type: 'string', enum: [...QUESTION_KINDS] },
        answer_mode: { type: 'string', enum: [...ANSWER_MODES] },
        choices: {
          type: 'array',
          maxItems: QUESTION_LIMITS.choicesMax,
          items: object({ id: Q.key, label: { type: 'string', minLength: 1, maxLength: QUESTION_LIMITS.choiceLabelMax } }, ['id', 'label']),
        },
        recommended_choice_id: Q.key,
        recommended_reason: { type: 'string', maxLength: QUESTION_LIMITS.reasonMax },
        batch_key: Q.key,
        batch_title: { type: 'string', maxLength: QUESTION_LIMITS.batchTitleMax },
      },
      ['slug', 'body', 'recipient_ids'],
    ),
    prepare(command, input) {
      const view = command.ctx.draft;
      const project = projectBySlug(view, input.slug);
      let cardId: string | undefined;
      if (input.card !== undefined && input.card !== null) {
        if (input.subject_kind !== undefined && input.subject_kind !== 'card')
          throw validation([fieldError('subject_kind', 'format', 'With card, the subject is the card.')]);
        cardId = loadCard(view, projectBoard(view, project.id, input.board), input.card).id;
      }
      const question = askQuestion(command, {
        projectId: project.id,
        subjectKind: cardId ? 'card' : (input.subject_kind ?? 'project'),
        subjectId: input.subject_id,
        cardId,
        body: input.body,
        recipientIds: input.recipient_ids,
        kind: input.kind,
        answerMode: input.answer_mode,
        choices: input.choices,
        recommendedChoiceId: input.recommended_choice_id,
        recommendedReason: input.recommended_reason,
        batchKey: input.batch_key,
        batchTitle: input.batch_title,
      });
      return json(questionView(view, command.actor, question));
    },
  },
  {
    name: 'question_reply',
    kind: 'write',
    tier: 'participate',
    surfaces: ['mcp', 'console'],
    title: 'Answer a question',
    description:
      'Answers a question addressed to you (text, a choice, or both, by its answer mode); only your own pending state is satisfied. Anyone else allowed in the thread posts a reply that satisfies nobody. expected_revision refuses the answer if the question changed since you read it.',
    input: writeInput(
      { question_id: Q.question_id, body: { type: 'string', maxLength: LIMITS.bodyMax }, choice_id: Q.key, expected_revision: Q.revision },
      ['question_id'],
    ),
    prepare(command, input) {
      const question = loadQuestion(command.ctx.draft, input.question_id);
      const outcome = answerQuestion(command, question, { body: input.body, choiceId: input.choice_id, expectedRevision: input.expected_revision });
      return json({
        message_id: outcome.message.id,
        kind: outcome.kind,
        recipient_status: outcome.recipientStatus,
        settled: outcome.settled,
        question: questionView(command.ctx.draft, command.actor, outcome.question),
      });
    },
  },
  {
    name: 'question_answer_group',
    kind: 'write',
    tier: 'participate',
    surfaces: ['console'],
    title: 'Accept the recommendations of a group',
    description:
      'Answers every open question of a batch that waits for you with its recommended choice, each as its own answer, in one step (at most 25). Questions without a recommendation or not waiting for you are skipped and listed. question_ids narrows the group; expected_revisions refuses if a question changed since you read it.',
    input: writeInput(
      {
        slug: S.slug,
        batch_key: Q.key,
        question_ids: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: QUESTION_LIMITS.groupMax },
        note: { type: 'string', maxLength: LIMITS.bodyMax },
        expected_revisions: { type: 'object', additionalProperties: { type: 'integer', minimum: 1 } },
      },
      ['slug', 'batch_key'],
    ),
    prepare(command, input) {
      const view = command.ctx.draft;
      const project = projectBySlug(view, input.slug);
      const { answered, skipped } = answerQuestionGroup(command, project, {
        batchKey: input.batch_key,
        questionIds: input.question_ids,
        note: input.note,
        expectedRevisions: input.expected_revisions,
      });
      return json({
        answered: answered.map((outcome) => ({
          question_id: outcome.question.id,
          message_id: outcome.message.id,
          choice_id: outcome.message.choiceId,
          settled: outcome.settled,
        })),
        skipped,
        questions: answered.map((outcome) => questionView(view, command.actor, view.get('boardQuestions', outcome.question.id)!)),
      });
    },
  },
  {
    name: 'question_followup',
    kind: 'write',
    tier: 'participate',
    surfaces: ['mcp', 'console'],
    title: 'Follow up',
    description: 'Asks again in the thread. Only the named recipients become pending (again); a closed question reopens unless it was decided.',
    input: writeInput({ question_id: Q.question_id, body: Q.body, recipient_ids: Q.recipients }, ['question_id', 'body', 'recipient_ids']),
    prepare(command, input) {
      const question = loadQuestion(command.ctx.draft, input.question_id);
      const outcome = followUpQuestion(command, question, { body: input.body, recipientIds: input.recipient_ids });
      return json({ message_id: outcome.message.id, question: questionView(command.ctx.draft, command.actor, outcome.question) });
    },
  },
  {
    name: 'question_close',
    kind: 'write',
    tier: 'participate',
    surfaces: ['mcp', 'console'],
    title: 'Close or decide a question',
    description:
      'Closes the question; recipients still pending are released without an answer. With decision {choice_id?, text, rationale}, the author records that they decided it themselves (outcome decided).',
    input: writeInput(
      {
        question_id: Q.question_id,
        note: { type: 'string', maxLength: QUESTION_LIMITS.outcomeNoteMax },
        decision: object(
          {
            choice_id: Q.key,
            text: { type: 'string', minLength: 1, maxLength: QUESTION_LIMITS.decisionTextMax },
            rationale: { type: 'string', minLength: 1, maxLength: QUESTION_LIMITS.rationaleMax },
          },
          ['text', 'rationale'],
        ),
      },
      ['question_id'],
    ),
    prepare(command, input) {
      const question = loadQuestion(command.ctx.draft, input.question_id);
      const outcome = closeQuestion(command, question, { note: input.note, decision: input.decision });
      return json({ message_id: outcome.message.id, question: questionView(command.ctx.draft, command.actor, outcome.question) });
    },
  },
  {
    name: 'question_message_edit',
    kind: 'write',
    tier: 'participate',
    surfaces: ['mcp', 'console'],
    title: 'Correct a message',
    description: 'Corrects your own question, answer, reply or follow-up. A corrected answer loses its recorded handling and shows as new to the author again.',
    input: writeInput({ message_id: { type: 'string' }, body: Q.body, expected_revision: Q.revision }, ['message_id', 'body', 'expected_revision']),
    async prepare(command, input, deps) {
      const outcome = await editQuestionMessage(command, deps.db, { messageId: input.message_id, body: input.body, expectedRevision: input.expected_revision });
      return json({
        message_id: outcome.message.id,
        revision: outcome.message.revision,
        question: questionView(command.ctx.draft, command.actor, outcome.question),
      });
    },
  },
  // ── inbox ──
  {
    name: 'inbox_mark_read',
    kind: 'write',
    tier: 'participate',
    surfaces: ['console'],
    title: 'Mark read',
    description: 'Marks the answers the console showed as read for you. The only place read markers are set; agents never mark anything read.',
    input: writeInput(
      {
        message_ids: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: INBOX_LIMITS.markReadMax },
        message_revisions: { type: 'object', additionalProperties: { type: 'integer', minimum: 1 } },
      },
      ['message_ids'],
    ),
    prepare: (command, input) => json(markRead(command, input)),
  },
  {
    name: 'inbox_record_handling',
    kind: 'write',
    tier: 'participate',
    surfaces: ['mcp', 'console'],
    title: 'Record answer handling',
    description:
      'After evaluating an answer to your question, record every point: in_progress, resolved, waiting_on_other (link a later follow-up in this thread) or needs_author_decision (who must decide). An open decision cannot be replaced; resolved points hide the answer from your new answers.',
    input: writeInput(
      {
        message_id: { type: 'string' },
        expected_message_revision: Q.revision,
        expected_handling_revision: { type: 'integer', minimum: 0 },
        points: {
          type: 'array',
          maxItems: HANDLING_LIMITS.pointsMax,
          items: object(
            {
              id: Q.key,
              summary: { type: 'string', minLength: 1, maxLength: HANDLING_LIMITS.summaryMax },
              status: { type: 'string', enum: ['in_progress', 'resolved', 'waiting_on_other', 'needs_author_decision'] },
              followup_message_id: { type: 'string' },
              assignee_id: { type: 'string', maxLength: 191 },
            },
            ['id', 'summary', 'status'],
          ),
        },
      },
      ['message_id', 'expected_message_revision', 'expected_handling_revision', 'points'],
    ),
    prepare: (command, input) => json(recordHandling(command, input)),
  },
  {
    name: 'inbox_answer_decision',
    kind: 'write',
    tier: 'participate',
    surfaces: ['mcp', 'console'],
    title: 'Decide a point',
    description: 'Decides an open needs_author_decision point addressed to you.',
    input: writeInput(
      {
        message_id: { type: 'string' },
        point_id: Q.key,
        answer: { type: 'string', minLength: 1, maxLength: HANDLING_LIMITS.answerMax },
        expected_message_revision: Q.revision,
        expected_handling_revision: Q.revision,
      },
      ['message_id', 'point_id', 'answer', 'expected_message_revision', 'expected_handling_revision'],
    ),
    prepare: (command, input) => json(answerDecision(command, input)),
  },
];
