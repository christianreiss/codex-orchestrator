<script lang="ts">
  /**
   * One asked decision's board question, embedded as card #3's `QuestionThread`.
   * The thread and the names of its participants load here under the board's own
   * keys; answering goes through the board's answer path (one answer path, D8).
   */
  import { createQuery, useQueryClient } from "@tanstack/svelte-query";
  import QuestionThread from "#lib/components/board/QuestionThread.svelte";
  import { principalName } from "#lib/components/board/board-model.ts";
  import { StateBlock } from "#lib/components/page/index.ts";
  import { boardKeys, fetchBoardMembers, fetchQuestions, runBoardWrite, type QuestionView } from "#lib/api/board.ts";

  type Props = { questionId: string; project: string; me: string | null; answering?: boolean };
  let { questionId, project, me, answering = false }: Props = $props();

  const qc = useQueryClient();
  const thread = createQuery(() => ({ queryKey: [...boardKeys.questions(project), "id", questionId], queryFn: () => fetchQuestions({ question_id: questionId }), enabled: !!project }));
  const members = createQuery(() => ({ queryKey: boardKeys.members(project), queryFn: () => fetchBoardMembers(project), enabled: !!project }));
  const question = $derived<QuestionView | undefined>(thread.data?.questions[0]);
  const nameOf = (id: string) => principalName(id, members.data?.members, me);

  function refresh() {
    void qc.invalidateQueries({ queryKey: ["board-inbox"] });
    void qc.invalidateQueries({ queryKey: boardKeys.all });
    void qc.invalidateQueries({ queryKey: ["plan"] });
    void qc.invalidateQueries({ queryKey: ["plans"] });
  }
  async function run(op: "question_reply" | "question_close" | "question_followup", input: Record<string, unknown>, requestId: string) {
    const result = await runBoardWrite(op, { question_id: questionId, ...input }, requestId);
    if (result.ok) { refresh(); return { ok: true as const }; }
    return { ok: false as const, message: result.message, uncertain: result.uncertain };
  }
</script>

{#if thread.isPending}
  <StateBlock state="loading" message="Loading the question" rows={2} />
{:else if !question && thread.isError}
  <StateBlock state="error" cause={thread.error} message={`Could not load the question: ${thread.error.message}`} onRetry={() => void thread.refetch()} retryLabel="Retry question" />
{:else if !question}
  <p class="text-body-sm text-muted-foreground">The question is no longer available.</p>
{:else}
  <QuestionThread
    {question}
    {me}
    {nameOf}
    {answering}
    headingLevel={4}
    onReply={answering ? ({ body, choiceId, requestId }) => run("question_reply", { ...(body ? { body } : {}), ...(choiceId ? { choice_id: choiceId } : {}) }, requestId) : undefined}
    onClose={({ note, requestId, decision }) => run("question_close", { ...(note ? { note } : {}), ...(decision ? { decision } : {}) }, requestId)}
    onFollowUp={({ body, recipientIds, requestId }) => run("question_followup", { body, recipient_ids: recipientIds }, requestId)}
    people={members.data?.members ?? []}
  />
{/if}
