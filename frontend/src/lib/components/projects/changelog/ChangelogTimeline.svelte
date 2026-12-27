<script lang="ts">
  /**
   * What was changed and why, newest first, by day: one project (`slug`), one card (`slug` and `cardId`, a
   * short list without filters) or every project. A search is ranked by relevance, so its results have no days.
   */
  import { createInfiniteQuery, createMutation, createQuery, useQueryClient } from "@tanstack/svelte-query";
  import { MediaQuery } from "svelte/reactivity";
  import { toast } from "svelte-sonner";
  import Plus from "@lucide/svelte/icons/plus";
  import { FilterMenu, FilterOptions, StateBlock, Toolbar } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import { buildHostLabelMap, hostsForLogsQuery } from "#lib/api/logs.ts";
  import { CHANGELOG_KINDS, deleteChangelogEntry, fetchChangelog, fetchFleetChangelog, fetchProjects, projectKeys, type ChangelogEntry, type ChangelogListResponse } from "#lib/api/projects.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { UrlFilters } from "#lib/utils/url-filters.svelte.ts";
  import { CardNames } from "../card-names.svelte.ts";
  import DayList from "../DayList.svelte";
  import ChangelogEntrySheet from "./ChangelogEntrySheet.svelte";
  import ChangelogRow from "./ChangelogRow.svelte";
  import { kindWord } from "./changelog-text.ts";

  type Props = {
    /** One project; without it the timeline spans every project. */
    slug?: string | null;
    /** One card of that project. */
    cardId?: string | null;
    /** The project page's "New entry" button opens the editor through this. */
    writing?: boolean;
  };
  let { slug = null, cardId = null, writing = $bindable(false) }: Props = $props();

  const PAGE = 50;
  const qc = useQueryClient();
  const phone = new MediaQuery("max-width: 639px");
  const fleet = $derived(!slug);
  const canWrite = $derived($authStore.can("projects.manage"));

  // svelte-ignore state_referenced_locally -- a card's list has no filters, so it must not touch the board's address
  const filterState = cardId ? null : new UrlFilters({ q: "", kind: "", project: "" });
  const values = $derived(filterState?.values ?? { q: "", kind: "", project: "" });
  // Typing waits a moment before it asks.
  // svelte-ignore state_referenced_locally
  let query = $state(values.q.trim());
  $effect(() => {
    const next = values.q.trim();
    const timer = setTimeout(() => (query = next), 250);
    return () => clearTimeout(timer);
  });
  const filters = $derived({ q: query || undefined, kind: values.kind || undefined, card_id: cardId || undefined, project: (fleet && values.project) || undefined });

  const list = createInfiniteQuery(() => ({
    queryKey: fleet ? projectKeys.fleetChangelog(filters) : projectKeys.changelog(slug!, filters),
    queryFn: ({ pageParam }: { pageParam: number | undefined }): Promise<ChangelogListResponse> =>
      fleet
        ? fetchFleetChangelog({ ...filters, limit: PAGE, before_id: pageParam, payloads: "full" })
        : fetchChangelog(slug!, { ...filters, limit: cardId ? 5 : PAGE, before_id: pageParam, payloads: "full" }),
    initialPageParam: undefined as number | undefined,
    getNextPageParam: (last: ChangelogListResponse) => (cardId ? undefined : (last.next_before_id ?? undefined)),
  }));
  const entries = $derived((list.data?.pages ?? []).flatMap((page) => page.entries));

  // The fleet's answer names each card itself; one project's has only its id.
  const cards = new CardNames(() => (slug && !cardId ? slug : ""));
  const cardOf = (entry: ChangelogEntry) => {
    if (!entry.card_id || cardId) return undefined;
    if (fleet) return entry.card ? { name: `#${entry.card.number} ${entry.card.title}` } : { name: "Card removed", gone: true };
    return { name: cards.name(entry.card_id) ?? `Card ${entry.card_id.slice(0, 8)}`, gone: cards.gone(entry.card_id) };
  };
  const hosts = createQuery(() => ({ ...hostsForLogsQuery(), enabled: $authStore.can("hosts.read") }));
  const hostNames = $derived(buildHostLabelMap(hosts.data ?? []));
  const author = (entry: ChangelogEntry) => (entry.author_host_id == null ? "Operator" : (hostNames.get(String(entry.author_host_id))?.split(".")[0] ?? `Host ${entry.author_host_id}`));

  const projects = createQuery(() => ({ queryKey: projectKeys.list, queryFn: fetchProjects, enabled: fleet }));
  const projectName = (key: string) => projects.data?.projects.find((project) => project.slug === key)?.title || key;
  const projectOptions = $derived([{ value: "", label: "All projects" }, ...(projects.data?.projects ?? []).map((project) => ({ value: project.slug, label: project.title || project.slug }))]);

  let editorOpen = $state(false);
  let editing = $state<ChangelogEntry | null>(null);
  let deleteTarget = $state<ChangelogEntry | null>(null);
  let deleteOpen = $state(false);
  function edit(entry: ChangelogEntry | null) { editing = entry; editorOpen = true; }
  $effect(() => { if (writing) { writing = false; edit(null); } });

  const remove = createMutation(() => ({
    mutationFn: (entry: ChangelogEntry) => deleteChangelogEntry(entry.project, entry.id),
    onSuccess: (_result, entry) => {
      toast.success(`Deleted changelog entry #${entry.id}`);
      void qc.invalidateQueries({ queryKey: ["project", entry.project, "changelog"] });
      void qc.invalidateQueries({ queryKey: ["projects", "changelog"] });
      deleteOpen = false;
    },
  }));
</script>

{#snippet projectSelect(classes: string)}<SimpleSelect class={classes} aria-label="Project" options={projectOptions} value={values.project} onValueChange={(value) => { if (filterState) filterState.values.project = value; }} />{/snippet}
{#snippet row(entry: ChangelogEntry)}
  <ChangelogRow
    {entry}
    card={cardOf(entry)}
    author={author(entry)}
    project={fleet ? projectName(entry.project) : undefined}
    dated={!!cardId || !!query}
    onEdit={canWrite ? () => edit(entry) : undefined}
    onDelete={canWrite ? () => { deleteTarget = entry; deleteOpen = true; } : undefined}
  />
{/snippet}

{#if filterState && (list.isPending || entries.length > 0 || filterState.active)}
  <Toolbar bind:search={filterState.values.q} searchPlaceholder="Search changelog" count={filterState.active && list.data ? `${entries.length}${list.hasNextPage ? "+" : ""} ${entries.length === 1 ? "entry" : "entries"}` : undefined}>
    {#snippet filters()}
      {#if fleet && !phone.current}{@render projectSelect("w-48")}{/if}
      <FilterMenu active={(values.kind ? 1 : 0) + (phone.current && values.project ? 1 : 0)} onClear={() => { filterState.values.kind = ""; if (phone.current) filterState.values.project = ""; }}>
        {#if fleet && phone.current}<div><p class="section-label mb-1.5">Project</p>{@render projectSelect("w-full")}</div>{/if}
        <FilterOptions label="Kind" options={[{ value: "", label: "Every kind" }, ...CHANGELOG_KINDS.map((kind) => ({ value: kind, label: kindWord(kind) }))]} value={values.kind} onChange={(kind) => (filterState.values.kind = kind)} />
      </FilterMenu>
    {/snippet}
  </Toolbar>
{/if}

{#if list.isError}<StateBlock state={entries.length ? "stale" : "error"} cause={list.error} message={`Could not load the changelog: ${list.error.message}`} onRetry={() => void list.refetch()} />{/if}
{#if list.isPending}
  <StateBlock state="loading" message="Loading the changelog" rows={cardId ? 2 : 6} />
{:else if entries.length}
  {#if cardId}<ul class="-mx-3 divide-y">{#each entries as entry (entry.id)}{@render row(entry)}{/each}</ul>
  {:else}
    <DayList rows={entries} key={(entry) => `${entry.project}:${entry.id}`} level={fleet ? 2 : 3} ranked={query ? "Best matches first" : undefined}>
      {#snippet children(entry)}{@render row(entry)}{/snippet}
    </DayList>
  {/if}
{:else if !list.isError}
  {#if filterState?.active}<StateBlock state="no-match" message="No entry matches" onClearFilters={() => filterState.clear()} />
  {:else if cardId}<p class="text-body-sm text-muted-foreground">Nothing in the changelog about this card yet.</p>
  {:else}<StateBlock state="empty" message="No changelog entries yet" description="Agents write down here what they changed and why." />{/if}
{/if}

{#if list.hasNextPage}
  <div class="flex justify-center"><Button variant="outline" size="sm" disabled={list.isFetchingNextPage} onclick={() => void list.fetchNextPage()}>{list.isFetchingNextPage ? "Loading…" : "Load older entries"}</Button></div>
{/if}
{#if cardId && canWrite}<Button variant="outline" size="sm" onclick={() => edit(null)}><Plus class="h-4 w-4" aria-hidden="true" /> New entry</Button>{/if}

{#if slug || editing}<ChangelogEntrySheet bind:open={editorOpen} slug={editing?.project ?? slug ?? ""} entry={editing} {cardId} />{/if}

<ConfirmDialog
  bind:open={deleteOpen}
  title={deleteTarget ? `Delete changelog entry #${deleteTarget.id}?` : "Delete changelog entry?"}
  description={deleteTarget ? `“${deleteTarget.title}” leaves the changelog. The project's event log keeps what it said.` : ""}
  confirmLabel="Delete entry"
  destructive
  busy={remove.isPending}
  error={remove.isError ? remove.error.message : null}
  onConfirm={() => { if (deleteTarget) remove.mutate(deleteTarget); }}
  onClose={() => remove.reset()}
/>
