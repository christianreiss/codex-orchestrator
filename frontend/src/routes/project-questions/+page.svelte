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
  import { createQuery } from "@tanstack/svelte-query";
  import { PageShell, StateBlock } from "#lib/components/page/index.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import { WarningIcon } from "#lib/verdict/tone-icons.ts";
  import InboxThread from "#lib/components/board/InboxThread.svelte";
  import DecisionAnswer from "#lib/components/board/DecisionAnswer.svelte";
  import { consolePrincipal } from "#lib/components/board/board-model.ts";
  import { boardDisabled, boardKeys, fetchInbox } from "#lib/api/board.ts";
  import { fetchProjects, projectKeys } from "#lib/api/projects.ts";
  import { UrlFilters } from "#lib/utils/url-filters.svelte.ts";
  import { authStore } from "#lib/stores/auth.ts";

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

  const waiting = $derived(inbox.data?.open_for_me ?? []);
  const decisions = $derived(inbox.data?.decisions_for_me ?? []);
  const answers = $derived(inbox.data?.new_answers ?? []);
  // A question with a new answer is shown once, under New answers.
  const asked = $derived((inbox.data?.asked_by_me ?? []).filter((entry) => !answers.some((answer) => answer.question.id === entry.question.id)));
  const calm = $derived(inbox.isSuccess && !waiting.length && !decisions.length);
</script>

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
          {#each waiting as entry (entry.question.id)}<InboxThread {entry} {me} answering />{/each}
        </section>
      {/if}

      {#if decisions.length}
        <section aria-labelledby="questions-decisions" class="space-y-3">
          <h2 id="questions-decisions" class="flex items-center gap-1.5 text-h2 text-warning-muted-foreground"><WarningIcon class="h-4 w-4" aria-hidden="true" />Decisions for you · {decisions.length}</h2>
          {#each decisions as entry (entry.message_id + entry.point.id)}
            <div class="space-y-2">
              <InboxThread {entry} {me} />
              <DecisionAnswer messageId={entry.message_id} pointId={entry.point.id} summary={entry.point.summary} messageRevision={entry.message_revision} handlingRevision={entry.handling_revision} />
            </div>
          {/each}
        </section>
      {/if}

      {#if answers.length}
        <section aria-labelledby="questions-answers" class="space-y-3">
          <h2 id="questions-answers" class="text-h2">New answers · {answers.length}</h2>
          {#each answers as entry (entry.question.id)}<InboxThread {entry} {me} unread={{ ids: entry.unread_message_ids, revisions: entry.unread_message_revisions }} />{/each}
        </section>
      {/if}

      {#if asked.length}
        <section aria-labelledby="questions-asked" class="space-y-3">
          <h2 id="questions-asked" class="text-h2 text-muted-foreground">Asked by you, still open</h2>
          {#each asked as entry (entry.question.id)}<InboxThread {entry} {me} />{/each}
        </section>
      {/if}
    {/if}
  {/if}
</PageShell>
