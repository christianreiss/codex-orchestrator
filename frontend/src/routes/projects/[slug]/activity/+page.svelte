<script lang="ts">
  /** Everything that ever happened in this project, newest first, in words. Agents read the same log to catch up. */
  import { createInfiniteQuery, createQuery } from "@tanstack/svelte-query";
  import { page } from "$app/state";
  import type { Snapshot } from "./$types";
  import { consolePrincipal, principalName } from "#lib/components/board/board-model.ts";
  import { StateBlock } from "#lib/components/page/index.ts";
  import DayList from "#lib/components/projects/DayList.svelte";
  import ProjectEventRow from "#lib/components/projects/ProjectEventRow.svelte";
  import { CardNames } from "#lib/components/projects/card-names.svelte.ts";
  import { eventSentence } from "#lib/components/projects/project-events.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { boardKeys, fetchBoardMembers, fetchBoardView } from "#lib/api/board.ts";
  import { buildHostLabelMap, hostsForLogsQuery } from "#lib/api/logs.ts";
  import { fetchChanges, projectKeys } from "#lib/api/projects.ts";
  import type { ProjectChange } from "#lib/api/types.ts";
  import { authStore } from "#lib/stores/auth.ts";

  /** Board events also carry who acted and on which card. */
  type LogEntry = ProjectChange & { actorId?: string | null; cardId?: string | null; created_at?: string | null };
  /** The server answers with at most this many events after a number, oldest first. */
  const PAGE = 200;
  const STEP = 50;
  const slug = $derived(page.params.slug ?? "");

  // To read backwards from the newest event, ask where the log ends (nothing comes after that number), then for the page before it.
  const log = createInfiniteQuery(() => ({
    queryKey: projectKeys.changes(slug),
    queryFn: async ({ pageParam }: { pageParam: number | null }) => {
      const end = pageParam ?? (await fetchChanges(slug, Number.MAX_SAFE_INTEGER)).latest_seq;
      const since = Math.max(0, end - PAGE);
      const { changes } = await fetchChanges(slug, since);
      return { since, changes: changes.filter((change) => pageParam === null || change.seq <= pageParam).sort((a, b) => b.seq - a.seq) as LogEntry[] };
    },
    initialPageParam: null as number | null,
    getNextPageParam: (last: { since: number }) => last.since || undefined,
    enabled: slug.length > 0,
  }));
  const loaded = $derived((log.data?.pages ?? []).flatMap((part) => part.changes).map((change) => ({ ...change, created_at: change.createdAt })));

  let shown = $state(STEP);
  let open = $state<number | null>(null);
  $effect(() => { void slug; open = null; });
  const rows = $derived(loaded.slice(0, shown));
  const more = $derived(loaded.length > shown || log.hasNextPage);
  function older() {
    shown += STEP;
    if (shown > loaded.length && log.hasNextPage) void log.fetchNextPage();
  }

  const onBoard = $derived(loaded.some((change) => change.eventType === "board" || change.eventType === "card"));
  const cards = new CardNames(() => (onBoard ? slug : ""));
  const members = createQuery(() => ({ queryKey: boardKeys.members(slug), queryFn: () => fetchBoardMembers(slug), enabled: onBoard }));
  const board = createQuery(() => ({ queryKey: boardKeys.board(slug), queryFn: () => fetchBoardView(slug), enabled: onBoard }));
  const hosts = createQuery(() => ({ ...hostsForLogsQuery(), enabled: $authStore.can("hosts.read") }));
  const hostNames = $derived(buildHostLabelMap(hosts.data ?? []));
  const names = { card: (id: string) => cards.name(id), lane: (key: string) => board.data?.columns.find((column) => column.key === key)?.title };
  const hostOf = (change: LogEntry) => (change.sourceHostId == null ? undefined : (hostNames.get(String(change.sourceHostId)) ?? `Host ${change.sourceHostId}`));
  const actorOf = (change: LogEntry) => (change.actorId ? principalName(change.actorId, members.data?.members, consolePrincipal($authStore.user)) : (hostOf(change)?.split(".")[0] ?? "Operator"));

  export const snapshot: Snapshot<{ shown: number }> = {
    capture: () => ({ shown }),
    restore: (value) => { shown = value.shown; },
  };
</script>

{#if log.isError}<StateBlock state={loaded.length ? "stale" : "error"} cause={log.error} message={`Could not load the event log: ${log.error.message}`} onRetry={() => void log.refetch()} />{/if}
{#if log.isPending}
  <StateBlock state="loading" message="Loading the event log" rows={8} />
{:else if rows.length}
  <DayList {rows} key={(change) => change.seq}>
    {#snippet children(change)}<ProjectEventRow {slug} {change} parts={eventSentence(change, names)} actor={actorOf(change)} host={hostOf(change)} open={open === change.seq} onToggle={() => (open = open === change.seq ? null : change.seq)} />{/snippet}
  </DayList>
  {#if more}<div class="flex justify-center"><Button variant="outline" size="sm" disabled={log.isFetchingNextPage} onclick={older}>{log.isFetchingNextPage ? "Loading…" : "Load older events"}</Button></div>{/if}
{:else if !log.isError}
  <StateBlock state="empty" message="No events yet" description="Every change to this project's cards, documents and reports appears here." />
{/if}
