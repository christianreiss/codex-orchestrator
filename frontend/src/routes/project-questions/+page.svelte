<script lang="ts">
  /**
   * The operator's inbox of board questions across projects: what waits for their answer, points left
   * for them to decide, new answers to their own questions, then their open ones, quietly (BRD-4). The
   * first two are what the Overview and the Projects badge count. Reading marks nothing. Outside
   * /projects/… so it cannot shadow a project's slug.
   */
  import { resolve } from "$app/paths";
  import { createQuery } from "@tanstack/svelte-query";
  import DecisionAnswer from "#lib/components/board/DecisionAnswer.svelte";
  import InboxGroup from "#lib/components/board/InboxGroup.svelte";
  import InboxThread from "#lib/components/board/InboxThread.svelte";
  import { consolePrincipal } from "#lib/components/board/board-model.ts";
  import { PageShell, StateBlock } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import { boardDisabled, boardKeys, fetchInbox } from "#lib/api/board.ts";
  import { fetchProjects, projectKeys } from "#lib/api/projects.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { UrlFilters } from "#lib/utils/url-filters.svelte.ts";

  const me = $derived(consolePrincipal($authStore.user));
  const canAnswer = $derived($authStore.can("projects.participate"));
  const filterState = new UrlFilters({ project: "" });

  const projects = createQuery(() => ({ queryKey: projectKeys.list, queryFn: fetchProjects }));
  const inbox = createQuery(() => ({
    queryKey: filterState.values.project ? [...boardKeys.inbox(), filterState.values.project] : boardKeys.inbox(),
    queryFn: () => fetchInbox(filterState.values.project ? { slug: filterState.values.project } : {}),
    enabled: canAnswer,
  }));
  const nameOf = (slug: string | null) => projects.data?.projects.find((project) => project.slug === slug)?.title || slug || "";

  const waiting = $derived(inbox.data?.open_for_me ?? []);
  const decisions = $derived(inbox.data?.decisions_for_me ?? []);
  const answers = $derived(inbox.data?.new_answers ?? []);
  // A question with a new answer is shown once, under New answers.
  const asked = $derived((inbox.data?.asked_by_me ?? []).filter((entry) => !answers.some((answer) => answer.question.id === entry.question.id)));
  const slugs = $derived(new Set([...waiting, ...decisions, ...answers, ...asked].map((entry) => entry.question.project)));
  const nothing = $derived(inbox.isSuccess && !waiting.length && !decisions.length && !answers.length && !asked.length);
  /** One project needs no filter, unless it is the filter that left one. */
  const choice = $derived(slugs.size > 1 || !!filterState.values.project);
  const shown = (slug: string | null) => (slugs.size > 1 ? nameOf(slug) : undefined);
</script>

<PageShell title="Questions" inlineActions>
  {#snippet actions()}
    {#if canAnswer && choice}<SimpleSelect class="w-44 sm:w-56" aria-label="Project" options={[{ value: "", label: "All projects" }, ...(projects.data?.projects ?? []).map((project) => ({ value: project.slug, label: project.title || project.slug }))]} value={filterState.values.project} onValueChange={(value) => (filterState.values.project = value)} />{/if}
  {/snippet}

  {#if !canAnswer}
    <StateBlock state="denied" message="No questions for this account" capability="projects.participate" description="Questions go to people who take part in projects." />
  {:else if inbox.isPending}
    <StateBlock state="loading" message="Loading your questions" rows={4} />
  {:else if boardDisabled(inbox.error)}
    <StateBlock state="disabled" message="The project board is off" description="Questions live on it: nothing can be asked or answered until it is on again.">
      {#snippet action()}{#if $authStore.can("projects.manage")}<Button variant="outline" href={resolve("projects?settings=1")}>Project settings</Button>{/if}{/snippet}
    </StateBlock>
  {:else if inbox.isError && !inbox.data}
    <StateBlock state="error" cause={inbox.error} message={`Could not load your questions: ${inbox.error.message}`} onRetry={() => void inbox.refetch()} />
  {:else}
    {#if inbox.isError}<StateBlock state="stale" cause={inbox.error} message={`Could not refresh your questions: ${inbox.error.message}`} onRetry={() => void inbox.refetch()} />{/if}
    {#if nothing}
      <StateBlock state={filterState.values.project ? "no-match" : "empty"} message={filterState.values.project ? `No questions in ${nameOf(filterState.values.project)}` : "Nothing waits for you"} description={filterState.values.project ? undefined : "Questions from agents and people land here."} onClearFilters={() => (filterState.values.project = "")} />
    {:else}
      <div class="space-y-4">
        {#if !waiting.length && !decisions.length}<p class="text-body text-muted-foreground">Nothing waits for you.</p>{/if}
        <InboxGroup title="Waiting for your answer" entries={waiting} key={(entry) => entry.question.id}>
          {#snippet children(entry)}<InboxThread {entry} {me} project={shown(entry.question.project)} answering />{/snippet}
        </InboxGroup>
        <InboxGroup title="Decisions for you" entries={decisions} key={(entry) => entry.message_id + entry.point.id}>
          {#snippet children(entry)}
            <InboxThread {entry} {me} project={shown(entry.question.project)} pointId={entry.point.id}>
              <DecisionAnswer messageId={entry.message_id} pointId={entry.point.id} summary={entry.point.summary} messageRevision={entry.message_revision} handlingRevision={entry.handling_revision} />
            </InboxThread>
          {/snippet}
        </InboxGroup>
        <InboxGroup title="New answers" entries={answers} key={(entry) => entry.question.id}>
          {#snippet children(entry)}<InboxThread {entry} {me} project={shown(entry.question.project)} unread={{ ids: entry.unread_message_ids, revisions: entry.unread_message_revisions }} />{/snippet}
        </InboxGroup>
        <InboxGroup title="Asked by you, still open" counted={false} entries={asked} key={(entry) => entry.question.id}>
          {#snippet children(entry)}<InboxThread {entry} {me} project={shown(entry.question.project)} />{/snippet}
        </InboxGroup>
      </div>
    {/if}
  {/if}
</PageShell>
