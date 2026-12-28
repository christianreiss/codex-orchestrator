<script lang="ts">
  /** Who works in the browser and on which site. A row brings its page onto the screen. */
  import X from "@lucide/svelte/icons/x";
  import type { BrowserTask } from "#lib/api/browser.ts";
  import { IconAction, ListRow, RowList, StateBlock, StatusDot, Timestamp } from "#lib/components/page/index.ts";
  import { siteOf, taskOwner, taskState } from "./browser-words";

  type Props = { tasks: BrowserTask[] | undefined; loading: boolean; error: Error | null; selected: string; onSelect: (id: string) => void; onClose: (task: BrowserTask) => void; onRetry: () => void };
  let { tasks, loading, error, selected, onSelect, onClose, onRetry }: Props = $props();
</script>

{#if loading}<StateBlock state="loading" message="Loading browser tasks" />
{:else if error && !tasks}<StateBlock state="error" message="Could not load the browser tasks" cause={error} {onRetry} />
{:else if !tasks?.length}<StateBlock state="empty" message="No agent has used the browser yet" />
{:else}
  {#if error}<StateBlock state="stale" message="Could not refresh the browser tasks" cause={error} {onRetry} />{/if}
  <RowList label="Browser tasks">
    {#each tasks as task (task.id)}
      {@const now = taskState(task)}
      {@const site = siteOf(task.tabs.at(-1)?.url)}
      <ListRow title={task.name} selected={selected === task.id} onclick={task.status === "open" ? () => onSelect(selected === task.id ? "" : task.id) : undefined} testId="browser-task">
        {#snippet leading()}<StatusDot state={now.dot} />{/snippet}
        {#snippet metaContent()}<span class="fact-line"><span>{now.words}</span><span>{taskOwner(task)}</span>{#if site}<span>{site}</span>{/if}{#if task.last_run_status === "unknown"}<span>last step unconfirmed</span>{/if}</span>{/snippet}
        {#snippet actions()}{#if task.status === "open"}<IconAction label="Close {task.name}" size="sm" disabled={task.running} onclick={() => onClose(task)}><X aria-hidden="true" /></IconAction>{/if}{/snippet}
        {#snippet trailing()}<span class="whitespace-nowrap text-body-sm text-muted-foreground"><Timestamp value={task.updated_at} /></span>{/snippet}
      </ListRow>
    {/each}
  </RowList>
{/if}
