<script lang="ts">
  /**
   * The signed-in operator's board questions across projects (pattern "List"),
   * in the order of what needs them: questions waiting for their answer (the
   * Needs-you row and the Projects badge count these), decision points
   * assigned to them, new answers to their own questions (a neutral count:
   * reading is not something the system waits on), then their own questions
   * still open (muted). Mark read is explicit and marks exactly the answers
   * shown; the inbox read itself never marks anything. Outside /projects/… so
   * it cannot shadow a project slug.
   */
  import { resolve } from "$app/paths";
  import { createQuery, useQueryClient } from "@tanstack/svelte-query";
  import { PageShell, StateBlock } from "#lib/components/page/index.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import { WarningIcon } from "#lib/verdict/tone-icons.ts";
  import QuestionThread from "#lib/components/board/QuestionThread.svelte";
  import { consolePrincipal, newRequestId, principalName } from "#lib/components/board/board-model.ts";
  import { boardDisabled, boardKeys, fetchInbox, runBoardWrite, type InboxEntry, type QuestionView } from "#lib/api/board.ts";
  import { fetchProjects, projectKeys } from "#lib/api/projects.ts";
  import { UrlFilters } from "#lib/utils/url-filters.svelte.ts";
  import { authStore } from "#lib/stores/auth.ts";

  const qc = useQueryClient();
  const auth = $derived($authStore);
  const me = $derived(consolePrincipal(auth.user));
  const canAnswer = $derived(auth.can("projects.participate"));
  const filterState = new UrlFilters({ project: "" });

  const projects = createQuery(() => ({ queryKey: projectKeys.list, queryFn: fetchProjects }));
  const inbox = createQuery(() => ({
    queryKey: filterState.values.project ? [...boardKeys.inbox(), filterState.values.project] : boardKeys.inbox(),
    queryFn: () => fetchInbox(filterState.values.project ? { slug: filterState.values.project } : {}),
    enabled: canAnswer,
  }));
  const projectOptions = $derived([
    { value: "", label: "All projects" },
    ...(projects.data?.projects ?? []).map((project) => ({ value: project.slug, label: project.slug })),
  ]);

  // The question views carry the names of their participants.
  const names = $derived.by(() => {
    const out = new Map<string, string>();
    for (const entry of [...(inbox.data?.open_for_me ?? []), ...(inbox.data?.decisions_for_me ?? []), ...(inbox.data?.new_answers ?? []), ...(inbox.data?.asked_open ?? [])]) {
      const question = entry.question;
      if (question.author.name) out.set(question.author.id, question.author.name);
      for (const recipient of question.recipients) if (recipient.name) out.set(recipient.id, recipient.name);
      for (const message of question.messages) if (message.author.name) out.set(message.author.id, message.author.name);
    }
    return out;
  });
  const nameOf = (id: string): string => names.get(id) ?? principalName(id, undefined, me);

  const cardLink = (entry: InboxEntry) =>
    entry.card ? `${resolve(`projects/${encodeURIComponent(entry.project)}/board`)}?card=${entry.card.number}` : resolve(`projects/${encodeURIComponent(entry.project)}/board`);

  function refresh() {
    void qc.invalidateQueries({ queryKey: ["board-inbox"] });
    void qc.invalidateQueries({ queryKey: boardKeys.all });
  }
  const replyTo = (question: QuestionView) => async ({ body, choiceId, requestId }: { body: string; choiceId: string | null; requestId: string }) => {
    const result = await runBoardWrite("question_reply", { question_id: question.id, ...(body ? { body } : {}), ...(choiceId ? { choice_id: choiceId } : {}) }, requestId);
    if (result.ok) { refresh(); return { ok: true as const }; }
    return { ok: false as const, message: result.message, uncertain: result.uncertain };
  };
  const markRead = async (messageIds: string[]) => {
    const result = await runBoardWrite("inbox_mark_read", { message_ids: messageIds }, newRequestId());
    if (result.ok) { refresh(); return { ok: true as const }; }
    return { ok: false as const, message: result.message, uncertain: result.uncertain };
  };

  const waiting = $derived(inbox.data?.open_for_me ?? []);
  const decisions = $derived(inbox.data?.decisions_for_me ?? []);
  const answers = $derived(inbox.data?.new_answers ?? []);
  const asked = $derived(inbox.data?.asked_open ?? []);
  const calm = $derived(inbox.isSuccess && !waiting.length && !decisions.length);
</script>

{#snippet where(entry: InboxEntry)}
  <p class="break-words text-body-sm text-muted-foreground">
    <a class="underline" href={cardLink(entry)}>{entry.project}{#if entry.card} · #{entry.card.number} {entry.card.title}{/if}</a>
    {#if entry.card?.column_title} · {entry.card.column_title}{/if}
  </p>
{/snippet}

<PageShell title="Questions" description="Board questions and decisions addressed to you, and answers to your own questions.">
  {#if !canAnswer}
    <StateBlock state="denied" message="No questions for this account" capability="projects.participate" description="Questions are addressed to people who take part in projects." />
  {:else}
    <div class="flex flex-wrap items-end gap-2">
      <div class="grid w-full gap-1 sm:w-auto">
        <label for="questions-project" class="text-body-sm font-medium">Project</label>
        <SimpleSelect id="questions-project" options={projectOptions} value={filterState.values.project} onValueChange={(value) => (filterState.values.project = value)} class="w-full sm:w-56" />
      </div>
    </div>

    {#if inbox.isPending}
      <StateBlock state="loading" message="Loading your questions" rows={4} />
    {:else if boardDisabled(inbox.error)}
      <StateBlock state="disabled" message="The project board is switched off for this fleet" description="Questions live on the board; nothing can be asked or answered while it is off.">
        {#snippet action()}{#if auth.can("projects.manage")}<a class="text-body-sm underline" href={resolve("projects")}>Project settings</a>{/if}{/snippet}
      </StateBlock>
    {:else if inbox.isError}
      <StateBlock state="error" cause={inbox.error} message={`Could not load your questions: ${inbox.error.message}`} onRetry={() => void inbox.refetch()} />
    {:else}
      {#if calm}<p class="text-body text-muted-foreground">Nothing waits for you.</p>{/if}

      {#if waiting.length}
        <section aria-labelledby="questions-waiting" class="space-y-3">
          <h2 id="questions-waiting" class="flex items-center gap-1.5 text-h2 text-warning-muted-foreground"><WarningIcon class="h-4 w-4" aria-hidden="true" />Waiting for your answer · {waiting.length}</h2>
          {#each waiting as entry (entry.question.id)}
            <div class="space-y-1">
              {@render where(entry)}
              <QuestionThread question={entry.question} {me} {nameOf} answering onReply={replyTo(entry.question)} />
            </div>
          {/each}
        </section>
      {/if}

      {#if decisions.length}
        <section aria-labelledby="questions-decisions" class="space-y-3">
          <h2 id="questions-decisions" class="flex items-center gap-1.5 text-h2 text-warning-muted-foreground"><WarningIcon class="h-4 w-4" aria-hidden="true" />Decisions for you · {decisions.length}</h2>
          {#each decisions as entry (entry.message_id)}
            <div class="space-y-1">
              {@render where(entry)}
              <QuestionThread question={entry.question} {me} {nameOf} />
            </div>
          {/each}
        </section>
      {/if}

      {#if answers.length}
        <section aria-labelledby="questions-answers" class="space-y-3">
          <h2 id="questions-answers" class="text-h2">New answers · {answers.length}</h2>
          {#each answers as entry (entry.question.id)}
            <div class="space-y-1">
              {@render where(entry)}
              <QuestionThread question={entry.question} {me} {nameOf} unreadIds={entry.unread_message_ids} onMarkRead={markRead} />
            </div>
          {/each}
        </section>
      {/if}

      {#if asked.length}
        <section aria-labelledby="questions-asked" class="space-y-3">
          <h2 id="questions-asked" class="text-h2 text-muted-foreground">Asked by you, still open</h2>
          {#each asked as entry (entry.question.id)}
            <div class="space-y-1">
              {@render where(entry)}
              <QuestionThread question={entry.question} {me} {nameOf} />
            </div>
          {/each}
        </section>
      {/if}
    {/if}
  {/if}
</PageShell>
