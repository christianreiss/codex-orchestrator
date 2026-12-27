<script lang="ts">
  /**
   * One changelog entry: what was done, the text that says why, and quietly its kind, its card, its tags
   * and who wrote it. A long text shows its opening until somebody asks for the rest.
   */
  import { slide } from "svelte/transition";
  import { resolve } from "$app/paths";
  import Pencil from "@lucide/svelte/icons/pencil";
  import Trash2 from "@lucide/svelte/icons/trash-2";
  import BoardText from "#lib/components/board/BoardText.svelte";
  import RowActions from "#lib/components/data-table/RowActions.svelte";
  import { Timestamp } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import type { ChangelogEntry } from "#lib/api/projects.ts";
  import { cn } from "#lib/utils/cn.ts";
  import { formatDateTime, formatTime } from "#lib/utils/format.ts";
  import { motionMs } from "#lib/utils/motion.ts";
  import { kindWord, opening } from "./changelog-text.ts";

  type Props = {
    entry: ChangelogEntry;
    /** Its card, by name; `gone` when it was deleted. */
    card?: { name: string; gone?: boolean };
    author: string;
    /** Name the project: the timeline shows more than one. */
    project?: string;
    /** No day stands above it (search results, a card's own entries), so it says when. */
    dated?: boolean;
    onEdit?: () => void;
    onDelete?: () => void;
  };
  let { entry, card, author, project, dated = false, onEdit, onDelete }: Props = $props();

  let whole = $state(false);
  const start = $derived(opening(entry.body));
  const home = $derived(`projects/${encodeURIComponent(entry.project)}`);
  const LINK = "relative rounded-sm outline-hidden transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring";
</script>

<li data-row class={cn("relative grid gap-x-4 px-3 py-3 sm:grid-cols-[minmax(0,1fr)_auto]", !dated && "sm:grid-cols-[2.75rem_minmax(0,1fr)_auto]")}>
  {#if !dated}<time class="pt-px text-body-sm tabular-nums text-muted-foreground max-sm:hidden" datetime={entry.created_at} title={formatDateTime(entry.created_at)}>{formatTime(entry.created_at, { zone: false })}</time>{/if}
  <div class="min-w-0 space-y-1">
    <p class={cn("text-body font-medium [overflow-wrap:anywhere]", (onEdit || onDelete) && "max-sm:pr-10")}>{entry.title}</p>
    {#if entry.body}
      <div id="changelog-{entry.id}-text">
        {#if whole}<div transition:slide={{ duration: motionMs(180) }}><BoardText text={entry.body} /></div>
        {:else if start.text}<BoardText text={start.text} quiet />{/if}
      </div>
      {#if start.more}<Button variant="link" size="sm" class="h-auto min-h-6 p-0" aria-expanded={whole} aria-controls="changelog-{entry.id}-text" onclick={() => (whole = !whole)}>{whole ? "Show less" : "Show all"}<span class="sr-only">{` of ${entry.title}`}</span></Button>{/if}
    {/if}
    <p class="text-body-sm text-muted-foreground [overflow-wrap:anywhere]">
      {#if !dated}<span class="tabular-nums sm:hidden">{formatTime(entry.created_at, { zone: false })}{" · "}</span>{/if}<span>{kindWord(entry.kind)}</span>
      {#if project}{" · "}<a class={LINK} href={resolve(`${home}/changelog`)}>{project}</a>{/if}
      {#if entry.card_id && card}{" · "}{#if card.gone}Card removed{:else}<a class={LINK} href={resolve(`${home}/board?card=${encodeURIComponent(entry.card_id)}`)}>{card.name}</a>{/if}{/if}
      {#if entry.tags.length}{" · "}{entry.tags.join(", ")}{/if}
      {" · "}{author}
      {#if dated}{" · "}<Timestamp value={entry.created_at} />{/if}
      {#if entry.updated_at !== entry.created_at}{" · "}<span title={formatDateTime(entry.updated_at)}>edited</span>{/if}
    </p>
  </div>
  {#if onEdit || onDelete}
    <div class="row-actions self-start max-sm:absolute max-sm:right-0 max-sm:top-0.5 sm:-my-1.5">
      <RowActions label="Actions for {entry.title}" actions={[...(onEdit ? [{ label: "Edit entry", icon: Pencil, onClick: onEdit }] : []), ...(onDelete ? [{ label: "Delete entry", icon: Trash2, destructive: true, onClick: onDelete }] : [])]} />
    </div>
  {/if}
</li>
