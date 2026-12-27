<script lang="ts">
  /**
   * One entry of the Questions page. The inbox carries only a question's opening, so the whole thread and
   * the names in it load here, under the keys the board uses. Answers and "Mark read" act on this entry.
   */
  import type { Snippet } from "svelte";
  import { resolve } from "$app/paths";
  import { createQuery, useQueryClient } from "@tanstack/svelte-query";
  import { boardKeys, fetchBoardMembers, fetchQuestions, runBoardWrite, type InboxEntry, type QuestionView } from "#lib/api/board.ts";
  import QuestionThread from "./QuestionThread.svelte";
  import { newRequestId, principalName } from "./board-model.ts";

  type Props = {
    entry: InboxEntry;
    me: string | null;
    /** The project's name, when the page shows more than one. */
    project?: string;
    answering?: boolean;
    /** New answers: the ids and revisions "Mark read" marks, exactly these. */
    unread?: { ids: readonly string[]; revisions: Record<string, number> };
    /** A decision point the entry asks for, drawn below the thread by `children`. */
    pointId?: string;
    children?: Snippet;
  };
  let { entry, me, project: projectName, answering = false, unread, pointId, children }: Props = $props();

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
  const board = $derived(resolve(`projects/${encodeURIComponent(project)}/board`));

  async function send(op: "question_reply" | "question_close" | "question_followup" | "inbox_mark_read", input: Record<string, unknown>, requestId: string) {
    const result = await runBoardWrite(op, op === "inbox_mark_read" ? input : { question_id: question.id, ...input }, requestId);
    if (!result.ok) return { ok: false as const, message: result.message, uncertain: result.uncertain };
    void qc.invalidateQueries({ queryKey: ["board-inbox"] });
    void qc.invalidateQueries({ queryKey: boardKeys.all });
    return { ok: true as const };
  }
  function markRead(ids: string[]) {
    const revisions = Object.fromEntries(ids.map((id) => [id, unread?.revisions[id]]).filter(([, revision]) => typeof revision === "number"));
    return send("inbox_mark_read", { message_ids: ids, ...(Object.keys(revisions).length ? { message_revisions: revisions } : {}) }, newRequestId());
  }
</script>

{#snippet about()}
  <span class="min-w-0 [overflow-wrap:anywhere] max-sm:order-last max-sm:basis-full">
    {#if entry.card}<a class="rounded-sm text-foreground outline-hidden transition-colors hover:text-primary focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:py-3.5" href="{board}?card={entry.card.number}">#{entry.card.number} {entry.card.title}</a>{#if projectName}{" · "}{projectName}{/if}
    {:else}<a class="rounded-sm outline-hidden transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:py-3.5" href={board}>{projectName ?? project}</a>{/if}
  </span>
{/snippet}

<QuestionThread
  {question}
  {me}
  {nameOf}
  {answering}
  {about}
  {pointId}
  {children}
  people={members.data?.members ?? []}
  loadingThread={thread.isPending}
  unreadIds={unread?.ids ?? []}
  onReply={answering ? ({ body, choiceId, requestId }) => send("question_reply", { ...(body ? { body } : {}), ...(choiceId ? { choice_id: choiceId } : {}) }, requestId) : undefined}
  onClose={({ note, requestId, decision }) => send("question_close", { ...(note ? { note } : {}), ...(decision ? { decision } : {}) }, requestId)}
  onFollowUp={({ body, recipientIds, requestId }) => send("question_followup", { body, recipient_ids: recipientIds }, requestId)}
  onMarkRead={unread ? markRead : undefined}
/>
{#if thread.isError}<p class="pt-1 text-body-sm text-muted-foreground sm:pl-9">Only the opening could be shown: {thread.error.message}</p>{/if}
