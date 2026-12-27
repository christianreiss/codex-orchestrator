<script lang="ts">
  /**
   * One view of Git merges: open requests, worktrees or history, as one line each. The row opens its detail.
   * Where several want into the same branch they stand together as its queue.
   */
  import EngineMark from "#lib/components/engines/EngineMark.svelte";
  import { DataTable, LiveSteps, StatusDot, Timestamp, type LiveStep } from "#lib/components/page/index.ts";
  import * as Table from "#lib/components/ui/table/index.ts";
  import { dayKey, dayLabel } from "#lib/portal/grouping.ts";
  import Branches from "./Branches.svelte";
  import { agentLabel, endState, mergeName, mergeState, queueState, queueSteps, repoName, rowAgent, rowTime, sourceBranch, staleLabel, withQueues, type GitQueue, type GitRow, type GitState, type GitView } from "./git-rows";

  type Item = GitRow | GitQueue;
  type Props = {
    rows: GitRow[] | undefined;
    view: GitView;
    loading: boolean;
    error: Error | null;
    filtered: boolean;
    onRetry: () => void;
    onClear: () => void;
    onOpen: (row: GitRow) => void;
  };
  let { rows, view, loading, error, filtered, onRetry, onClear, onOpen }: Props = $props();

  const HEADS: Record<GitView, readonly [string, string, string]> = {
    merges: ["Merge", "State", "Asked"],
    worktrees: ["Task", "Branch", "Last request"],
    history: ["Merge or worktree", "Result", "Ended"],
  };
  const EMPTY: Record<GitView, readonly [string, string]> = {
    merges: ["No open merge requests", "Agents ask here before they merge into a shared branch."],
    worktrees: ["No active worktrees", "Agents register the checkout they work in."],
    history: ["No history yet", "Finished merges and released worktrees are kept here."],
  };
  const NAMES: Record<GitView, string> = { merges: "Merges", worktrees: "Worktrees", history: "History" };
  const requestOf = (row: GitRow) => (row.kind === "lease" ? row.lease : row.kind === "recent" ? row.request : null);
  const name = (row: GitRow): string =>
    row.kind === "lease" ? mergeName(row.clone, row.lease)
      : row.kind === "recent" ? mergeName(row.clone, row.request)
        : row.kind === "stale" ? (row.stale.branch ?? "Detached worktree")
          : (row.worktree.task ?? row.worktree.branch ?? "Detached worktree");
  const items = $derived(rows && view === "merges" ? withQueues(rows) : rows);
  /** Nothing but queues: the heads would name columns that are not there. */
  const headless = $derived(!!items?.length && items.every((item) => item.kind === "queue"));
  const isTask = (row: GitRow) => row.kind === "worktree" && !!row.worktree.task;
  const dot = (row: GitRow) => (row.kind === "lease" ? mergeState(row.clone, row.lease).dot : row.kind === "worktree" ? (row.worktree.status === "uncertain" ? "off" : "on") : null);
  /** Only History has days, and it has no queues. */
  const day = (item: Item) => { const at = rowTime(item as GitRow); return { id: dayKey(at), label: dayLabel(at) }; };
  const key = (item: Item) => `${item.kind}:${item.id}`;
  const NAME = "min-w-0 rounded-sm text-left font-medium outline-hidden focus-visible:ring-2 focus-visible:ring-ring";
  const COVER = "min-h-6 after:absolute after:inset-0 focus-visible:ring-0 focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring";
</script>

{#snippet title(row: GitRow, cover: boolean)}
  {@const mark = dot(row)}
  {@const request = requestOf(row)}
  <span class="flex items-baseline gap-2.5">
    {#if mark}<StatusDot state={mark} class="translate-y-[-1px]" />{/if}
    <button type="button" class={[NAME, !isTask(row) && "font-mono text-body-sm", cover ? [COVER, "line-clamp-2 [overflow-wrap:anywhere]"] : "truncate"]} title={cover ? undefined : name(row)} onclick={() => onOpen(row)}>
      {#if request}<Branches from={sourceBranch(row.clone, request)} into={request.target_branch} />{:else}{name(row)}{/if}
    </button>
  </span>
{/snippet}

{#snippet note(text: string | null | undefined, mono = false)}
  {#if text}<span class="text-muted-foreground">{" · "}<span class={mono ? "font-mono" : undefined}>{text}</span></span>{/if}
{/snippet}

{#snippet merging(now: GitState)}
  <span class={now.dot === "failed" ? "font-medium text-destructive" : "text-foreground"}>{now.words}</span>
  {#if now.holder}<span class="font-mono text-foreground [overflow-wrap:anywhere]">{now.holder.name}</span>{:else}{@render note(now.note)}{/if}
{/snippet}

<!-- What the row is about, in words: whether it may merge, where it works, or how it ended. -->
{#snippet state(row: GitRow)}
  {#if row.kind === "lease"}
    {@render merging(mergeState(row.clone, row.lease))}
  {:else if row.kind === "worktree"}
    {@const { task, branch, target_branch: into, status } = row.worktree}
    <!-- The state stands first: a long branch name is cut, never what deviates. Its own branch only when the row is not already named after it. -->
    {#if status === "uncertain"}<span class="text-foreground">Owner disconnected</span><span class="text-muted-foreground">{" · "}</span>{/if}<span class={["text-muted-foreground", (task || into) && "font-mono"]}>{#if task || into}<Branches from={task && (branch ?? "Detached")} {into} />{:else}No target yet{/if}</span>
  {:else if row.kind === "recent"}
    {@const end = endState(row.request)}
    <span class="text-foreground">{end.words}</span>{@render note(end.note, end.words === "Merged")}
  {:else}
    <span class="text-foreground">{staleLabel(row.stale.status)}</span>{@render note(row.stale.task)}
  {/if}
{/snippet}

{#snippet who(row: GitRow)}
  {@const agent = rowAgent(row)}
  <span class="flex items-center gap-1.5">{#if agent?.engine}<EngineMark engine={agent.engine} labelled class="h-3.5 w-3.5" />{/if}{agent ? agentLabel(agent) : "—"}</span>
{/snippet}

{#snippet place({ clone }: Item)}
  <span title={clone.repo_root}>{repoName(clone.repo_root)}</span> <span title={clone.fqdn ?? undefined}>on {clone.fqdn?.split(".")[0] ?? `host ${clone.host_id}`}</span>
{/snippet}

<!-- Several want into one branch: who may merge stands on top, the others below it in the order they asked. -->
{#snippet line(queue: GitQueue, narrow: boolean)}
  <p class="mb-3 text-body-sm text-muted-foreground"><span class="font-medium text-foreground">Into <span class="font-mono">{queue.target}</span></span> <span class="ml-1">{@render place(queue)}</span></p>
  <LiveSteps steps={queueSteps(queue)} label={`Merges into ${queue.target} of ${repoName(queue.clone.repo_root)}`}>
    {#snippet item(_: LiveStep, index: number)}
      {@const row = queue.rows[index]}
      <div class="relative -mx-2 flex min-h-9 flex-wrap items-baseline gap-x-3 rounded-md px-2 py-2 text-body-sm text-muted-foreground transition-colors hover:bg-muted">
        <button type="button" class={[NAME, COVER, "font-mono text-foreground after:rounded-md [overflow-wrap:anywhere]", narrow && "basis-full"]} onclick={() => onOpen(row)}>{sourceBranch(row.clone, row.lease)}<span class="sr-only">{` → ${queue.target}`}</span></button>
        <!-- Facts are positioned and would lie above the row's button: the pointer goes through to it. -->
        <div class="fact-line pointer-events-none"><span class="[overflow-wrap:anywhere]">{@render merging(queueState(row))}</span>{@render who(row)}{#if narrow}<Timestamp value={rowTime(row)} />{/if}</div>
        {#if !narrow}<Timestamp value={rowTime(row)} class="ml-auto" />{/if}
      </div>
    {/snippet}
  </LiveSteps>
{/snippet}

<DataTable
  {items} {loading} {error} {onRetry} {key} {filtered}
  onClearFilters={onClear}
  emptyTitle={EMPTY[view][0]} emptyDescription={EMPTY[view][1]}
  caption={NAMES[view]}
  group={view === "history" ? day : undefined}
  columns={5}
>
  {#snippet head()}
    {#each [HEADS[view][0], HEADS[view][1], "Agent", "Repository", HEADS[view][2]] as label, index (label)}
      <Table.Head class={headless ? "sr-only" : index === 0 ? "w-[34%]" : undefined}>{label}</Table.Head>
    {/each}
  {/snippet}
  {#snippet row(item: Item)}
    {#if item.kind === "queue"}
      <Table.Row class="hover:bg-transparent"><Table.Cell colspan={5} class="py-4">{@render line(item, false)}</Table.Cell></Table.Row>
    {:else}
      <Table.Row class="cursor-pointer" onclick={(event: MouseEvent) => { if (!(event.target as HTMLElement).closest("a,button")) onOpen(item); }}>
        <Table.Cell class="max-w-0">{@render title(item, false)}</Table.Cell>
        <!-- One line; the sheet has the whole reason. -->
        <Table.Cell class="text-body-sm"><span class={["line-clamp-1", view === "merges" ? "[overflow-wrap:anywhere]" : "break-all"]} title={view === "merges" && item.kind === "lease" ? mergeState(item.clone, item.lease).note : undefined}>{@render state(item)}</span></Table.Cell>
        <Table.Cell class="whitespace-nowrap text-body-sm text-muted-foreground">{@render who(item)}</Table.Cell>
        <Table.Cell class="whitespace-nowrap text-body-sm text-muted-foreground">{@render place(item)}</Table.Cell>
        <Table.Cell class="whitespace-nowrap text-body-sm text-muted-foreground"><Timestamp value={rowTime(item)} /></Table.Cell>
      </Table.Row>
    {/if}
  {/snippet}
  {#snippet phone(item: Item)}
    {#if item.kind === "queue"}
      {@render line(item, true)}
    {:else}
      {@render title(item, true)}
      <div class={["mt-0.5 space-y-0.5 text-body-sm text-muted-foreground", dot(item) && "pl-[1.125rem]"]}>
        <p class="line-clamp-2 empty:hidden [overflow-wrap:anywhere]">{@render state(item)}</p>
        <div class="fact-line">{@render who(item)}<span>{@render place(item)}</span><Timestamp value={rowTime(item)} /></div>
      </div>
    {/if}
  {/snippet}
</DataTable>
