<script lang="ts">
  /** One view of Git merges: open requests, worktrees or history, as one line each. The row opens its detail. */
  import EngineMark from "#lib/components/engines/EngineMark.svelte";
  import { DataTable, StatusDot, Timestamp } from "#lib/components/page/index.ts";
  import * as Table from "#lib/components/ui/table/index.ts";
  import { dayKey, dayLabel } from "#lib/portal/grouping.ts";
  import { agentLabel, endState, mergeName, mergeState, repoName, rowAgent, rowTime, staleLabel, type GitRow, type GitView } from "./git-rows";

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
  const name = (row: GitRow): string =>
    row.kind === "lease" ? mergeName(row.clone, row.lease)
      : row.kind === "recent" ? mergeName(row.clone, row.request)
        : row.kind === "stale" ? (row.stale.branch ?? "Detached worktree")
          : (row.worktree.task ?? row.worktree.branch ?? "Detached worktree");
  /** Where a worktree works; its own branch only when the row is not already named after it. */
  const branches = (worktree: Extract<GitRow, { kind: "worktree" }>["worktree"]) =>
    [worktree.task && (worktree.branch ?? "Detached"), worktree.target_branch && `→ ${worktree.target_branch}`].filter(Boolean).join(" ");
  const isTask = (row: GitRow) => row.kind === "worktree" && !!row.worktree.task;
  const dot = (row: GitRow) => (row.kind === "lease" ? mergeState(row.clone, row.lease).dot : row.kind === "worktree" ? (row.worktree.status === "uncertain" ? "off" : "on") : null);
  const day = (row: GitRow) => ({ id: dayKey(rowTime(row)), label: dayLabel(rowTime(row)) });
  const key = (row: GitRow) => `${row.kind}:${row.id}`;
  const NAME = "min-w-0 rounded-sm text-left font-medium outline-hidden focus-visible:ring-2 focus-visible:ring-ring";
  const COVER = "min-h-6 after:absolute after:inset-0 focus-visible:ring-0 focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring";
</script>

{#snippet title(row: GitRow, cover: boolean)}
  {@const mark = dot(row)}
  <span class="flex items-baseline gap-2.5">
    {#if mark}<StatusDot state={mark} class="translate-y-[-1px]" />{/if}
    <button type="button" class={[NAME, !isTask(row) && "font-mono text-body-sm", cover ? [COVER, "line-clamp-2 [overflow-wrap:anywhere]"] : "truncate"]} title={cover ? undefined : name(row)} onclick={() => onOpen(row)}>{name(row)}</button>
  </span>
{/snippet}

{#snippet note(text: string | null | undefined, mono = false)}
  {#if text}<span class="text-muted-foreground">{" · "}<span class={mono ? "font-mono" : undefined}>{text}</span></span>{/if}
{/snippet}

<!-- What the row is about, in words: whether it may merge, where it works, or how it ended. -->
{#snippet state(row: GitRow)}
  {#if row.kind === "lease"}
    {@const now = mergeState(row.clone, row.lease)}
    <span class={now.dot === "failed" ? "font-medium text-destructive" : "text-foreground"}>{now.words}</span>
    {#if now.holder}<span class="font-mono text-foreground [overflow-wrap:anywhere]">{now.holder.name}</span>{:else}{@render note(now.note)}{/if}
  {:else if row.kind === "worktree"}
    {@const where = branches(row.worktree)}
    <!-- The state stands first: a long branch name is cut, never what deviates. -->
    {#if row.worktree.status === "uncertain"}<span class="text-foreground">Owner disconnected</span><span class="text-muted-foreground">{" · "}</span>{/if}<span class={["text-muted-foreground", where && "font-mono"]}>{where || "No target yet"}</span>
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

{#snippet place(row: GitRow)}
  <span title={row.clone.repo_root}>{repoName(row.clone.repo_root)}</span> <span title={row.clone.fqdn ?? undefined}>on {row.clone.fqdn?.split(".")[0] ?? `host ${row.clone.host_id}`}</span>
{/snippet}

<DataTable
  items={rows} {loading} {error} {onRetry} {key} {filtered}
  onClearFilters={onClear}
  emptyTitle={EMPTY[view][0]} emptyDescription={EMPTY[view][1]}
  caption={NAMES[view]}
  group={view === "history" ? day : undefined}
  columns={5}
>
  {#snippet head()}
    <Table.Head class="w-[34%]">{HEADS[view][0]}</Table.Head>
    <Table.Head>{HEADS[view][1]}</Table.Head>
    <Table.Head>Agent</Table.Head>
    <Table.Head>Repository</Table.Head>
    <Table.Head>{HEADS[view][2]}</Table.Head>
  {/snippet}
  {#snippet row(item: GitRow)}
    <Table.Row class="cursor-pointer" onclick={(event: MouseEvent) => { if (!(event.target as HTMLElement).closest("a,button")) onOpen(item); }}>
      <Table.Cell class="max-w-0">{@render title(item, false)}</Table.Cell>
      <!-- One line; the sheet has the whole reason. -->
      <Table.Cell class="text-body-sm"><span class={["line-clamp-1", view === "merges" ? "[overflow-wrap:anywhere]" : "break-all"]} title={view === "merges" && item.kind === "lease" ? mergeState(item.clone, item.lease).note : undefined}>{@render state(item)}</span></Table.Cell>
      <Table.Cell class="whitespace-nowrap text-body-sm text-muted-foreground">{@render who(item)}</Table.Cell>
      <Table.Cell class="whitespace-nowrap text-body-sm text-muted-foreground">{@render place(item)}</Table.Cell>
      <Table.Cell class="whitespace-nowrap text-body-sm text-muted-foreground"><Timestamp value={rowTime(item)} /></Table.Cell>
    </Table.Row>
  {/snippet}
  {#snippet phone(item: GitRow)}
    {@render title(item, true)}
    <div class={["mt-0.5 space-y-0.5 text-body-sm text-muted-foreground", dot(item) && "pl-[1.125rem]"]}>
      <p class="line-clamp-2 empty:hidden [overflow-wrap:anywhere]">{@render state(item)}</p>
      <div class="fact-line">{@render who(item)}<span>{@render place(item)}</span><Timestamp value={rowTime(item)} /></div>
    </div>
  {/snippet}
</DataTable>
