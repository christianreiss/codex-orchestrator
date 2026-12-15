<script lang="ts">
  /**
   * One inbox entry on the Questions page: the inbox carries a question's
   * opening preview, so the full thread (answers, handling) and the names of its
   * participants load here, under the keys the board page uses. Answering and
   * Mark read act on this entry only.
   */
  import { resolve } from "$app/paths";
  import { createQuery, useQueryClient } from "@tanstack/svelte-query";
  import QuestionThread from "./QuestionThread.svelte";
  import { newRequestId, principalName } from "./board-model";
  import { boardKeys, fetchBoardMembers, fetchQuestions, runBoardWrite, type InboxEntry, type QuestionView } from "#lib/api/board.ts";

  type Props = {
    entry: InboxEntry;
    me: string | null;
    answering?: boolean;
    /** New answers: the ids and revisions Mark read marks, exactly these. */
    unread?: { ids: readonly string[]; revisions: Record<string, number> };
  };
  let { entry, me, answering = false, unread }: Props = $props();

  const qc = useQueryClient();
  const project = $derived(entry.question.project ?? "");
  const thread = createQuery(() => ({
    queryKey: [...boardKeys.questions(project), "id", entry.question.id],
    queryFn: () => fetchQuestions({ question_id: entry.question.id }),
    enabled: !!project,
  }));
  const members = createQuery(() => ({ queryKey: boardKeys.members(project), queryFn: () => fetchBoardMembers(project), enabled: !!project }));
  const question = $derived<QuestionView>(thread.data?.questions[0] ?? entry.question);
  const nameOf = (id: string) => principalName(id, members.data?.members, me);

  const cardLink = $derived(
    entry.card
      ? `${resolve(`projects/${encodeURIComponent(project)}/board`)}?card=${entry.card.number}`
      : resolve(`projects/${encodeURIComponent(project)}/board`),
  );

  function refresh() {
    void qc.invalidateQueries({ queryKey: ["board-inbox"] });
    void qc.invalidateQueries({ queryKey: boardKeys.all });
  }
  async function reply({ body, choiceId, requestId }: { body: string; choiceId: string | null; requestId: string }) {
    const result = await runBoardWrite("question_reply", { question_id: question.id, ...(body ? { body } : {}), ...(choiceId ? { choice_id: choiceId } : {}) }, requestId);
    if (result.ok) { refresh(); return { ok: true as const }; }
    return { ok: false as const, message: result.message, uncertain: result.uncertain };
  }
  async function close({ note, requestId, decision }: { note: string; requestId: string; decision?: Record<string, string> }) {
    const result = await runBoardWrite("question_close", { question_id: question.id, ...(note ? { note } : {}), ...(decision ? { decision } : {}) }, requestId);
    if (result.ok) { refresh(); return { ok: true as const }; }
    return { ok: false as const, message: result.message, uncertain: result.uncertain };
  }
  async function followUp({ body, recipientIds, requestId }: { body: string; recipientIds: string[]; requestId: string }) {
    const result = await runBoardWrite("question_followup", { question_id: question.id, body, recipient_ids: recipientIds }, requestId);
    if (result.ok) { refresh(); return { ok: true as const }; }
    return { ok: false as const, message: result.message, uncertain: result.uncertain };
  }
  async function markRead(ids: string[]) {
    const revisions = Object.fromEntries(ids.map((id) => [id, unread?.revisions[id]]).filter(([, revision]) => typeof revision === "number"));
    const result = await runBoardWrite("inbox_mark_read", { message_ids: ids, ...(Object.keys(revisions).length ? { message_revisions: revisions } : {}) }, newRequestId());
    if (result.ok) { refresh(); return { ok: true as const }; }
    return { ok: false as const, message: result.message, uncertain: result.uncertain };
  }
</script>

<div class="space-y-1">
  <p class="break-words text-body-sm text-muted-foreground">
    <a class="inline-flex underline" href={cardLink}>{entry.card ? `${project} · #${entry.card.number} ${entry.card.title}` : project}</a>
  </p>
  <QuestionThread
    {question}
    {me}
    {nameOf}
    {answering}
    loadingThread={thread.isPending}
    onReply={answering ? reply : undefined}
    onClose={close}
    onFollowUp={followUp}
    people={members.data?.members ?? []}
    unreadIds={unread?.ids ?? []}
    onMarkRead={unread ? markRead : undefined}
  />
  {#if thread.isError}<p class="text-body-sm text-muted-foreground">Only the opening of this question could be shown: {thread.error.message}</p>{/if}
</div>
