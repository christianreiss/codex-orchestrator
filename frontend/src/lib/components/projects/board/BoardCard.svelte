<script lang="ts">
  import Timestamp from "#lib/components/page/Timestamp.svelte";
  import { cn } from "#lib/utils/cn.ts";
  import { Badge } from "#lib/components/ui/badge/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import * as DropdownMenu from "#lib/components/ui/dropdown-menu/index.ts";
  import MoreHorizontal from "@lucide/svelte/icons/more-horizontal";
  import Ban from "@lucide/svelte/icons/ban";
  import type { BoardCard, BoardColumn } from "#lib/api/types.ts";

  type Props = {
    card: BoardCard;
    columns: BoardColumn[];
    onMove: (columnId: string) => void;
    onRelease: () => void;
    onEdit: () => void;
    onDelete: () => void;
  };
  let { card, columns, onMove, onRelease, onEdit, onDelete }: Props = $props();

  const held = $derived(card.claim?.held === true);
  const holder = $derived(
    card.claim?.held
      ? [card.claim.username, card.claim.host].filter(Boolean).join(" on ")
      : null,
  );
  // Only a claim whose holder is gone needs the operator: the others release by themselves.
  const notConnected = $derived(held && card.claim?.ownership_state === "uncertain");
  const targets = $derived(columns.filter((column) => column.id !== card.column?.id));

  const waiting = $derived(card.waiting_on ?? []);
  // A due date only earns attention once it is past.
  const dueState = $derived.by(() => {
    if (!card.due_at) return null;
    const due = Date.parse(card.due_at);
    if (!Number.isFinite(due)) return null;
    const hoursOut = (due - Date.now()) / 3_600_000;
    return hoursOut < 0 ? "overdue" : hoursOut < 48 ? "soon" : "later";
  });
</script>

<article
  class={cn(
    "rounded-md border bg-card p-3 text-body transition-colors",
    held ? "border-primary/50" : "border-border",
  )}
>
  <div class="flex items-start justify-between gap-2">
    <div class="min-w-0">
      <span class="font-mono text-caption text-muted-foreground">#{card.number}</span>
      <h4 class="font-medium leading-snug break-words">{card.title}</h4>
    </div>
    <DropdownMenu.Root>
      <DropdownMenu.Trigger>
        {#snippet child({ props })}
          <Button {...props} variant="ghost" size="icon" class="h-8 w-8 shrink-0" aria-label="Card actions">
            <MoreHorizontal class="size-4" />
          </Button>
        {/snippet}
      </DropdownMenu.Trigger>
      <DropdownMenu.Content align="end">
        <!-- The label is a group heading: bits-ui throws at open without its Group. -->
        <DropdownMenu.Group>
          <DropdownMenu.Label>Move to</DropdownMenu.Label>
          {#each targets as target (target.id)}
            <DropdownMenu.Item onSelect={() => onMove(target.id)}>{target.title}</DropdownMenu.Item>
          {/each}
        </DropdownMenu.Group>
        <DropdownMenu.Separator />
        <DropdownMenu.Item onSelect={onEdit}>Edit</DropdownMenu.Item>
        {#if held}
          <DropdownMenu.Item onSelect={onRelease}>Force release</DropdownMenu.Item>
        {/if}
        <DropdownMenu.Item onSelect={onDelete} class="text-destructive">Archive card…</DropdownMenu.Item>
      </DropdownMenu.Content>
    </DropdownMenu.Root>
  </div>

  {#if card.blocked_reason}
    <!-- The agents that own the card handle a block; the operator only reads why. -->
    <p class="mt-2 flex items-start gap-1.5 text-body-sm text-muted-foreground"><Ban class="mt-0.5 size-3.5 shrink-0" aria-hidden="true" /><span class="min-w-0 break-words">{card.blocked_reason}</span></p>
  {/if}

  {#if waiting.length > 0}
    <p class="mt-2 text-body-sm text-muted-foreground">
      Waiting on {waiting.map((dep) => `#${dep.number}`).join(", ")}
    </p>
  {/if}

  <div class="mt-2 flex flex-wrap items-center gap-1">
    {#each card.labels as label (label)}
      <Badge variant="outline">{label}</Badge>
    {/each}
    {#if card.due_at}
      <Badge variant={dueState === "overdue" ? "destructive" : "outline"}>
        <span>due <Timestamp value={card.due_at} /></span>
      </Badge>
    {/if}
    {#if held}
      <!-- A holder whose process is gone does not release by itself: that is what
           tells an operator whether to wait or to force a release. -->
      <Badge variant={notConnected ? "warning" : "secondary"}>
        <span>
          {card.claim?.role ?? "held"} · {holder}
          {#if notConnected}· not connected{/if}
        </span>
      </Badge>
      {#if notConnected}<Button variant="outline" size="sm" class="h-6 px-2 text-caption" onclick={onRelease}>Force release</Button>{/if}
    {:else if card.claim?.release_reason}
      <span class="text-caption text-muted-foreground">{card.claim.release_reason}</span>
    {/if}
  </div>
</article>
