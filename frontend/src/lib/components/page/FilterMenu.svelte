<script lang="ts">
  /**
   * Every filter that is not worth a permanent control, behind one button. The button says how many are
   * set, so a narrowed list is never a surprise. Put `FilterOptions` or labelled selects inside. On a phone only the icon shows.
   */
  import type { Snippet } from "svelte";
  import ListFilter from "@lucide/svelte/icons/list-filter";
  import { Button } from "#lib/components/ui/button/index.ts";
  import * as Popover from "#lib/components/ui/popover/index.ts";
  import { cn } from "#lib/utils/cn.ts";

  type Props = {
    /** How many filters inside narrow the list. */
    active?: number;
    onClear?: () => void;
    label?: string;
    /** Only the icon at every width, as quiet as the icon buttons beside it (a narrow list column). */
    compact?: boolean;
    children: Snippet;
    class?: string;
  };
  let { active = 0, onClear, label = "Filter", compact = false, children, class: className }: Props = $props();
</script>

<Popover.Root>
  <Popover.Trigger>
    {#snippet child({ props })}
      <Button {...props} variant={compact ? "ghost" : "outline"} class={cn(compact && ["min-w-9 px-2.5", active === 0 && "text-muted-foreground hover:text-foreground"], active > 0 && "border-primary/40 bg-accent text-accent-foreground hover:bg-accent", className)} aria-label={active === 0 ? label : `${label}, ${active} set`} title={compact ? label : undefined}>
        <ListFilter class="h-4 w-4" aria-hidden="true" /><span class={compact ? "sr-only" : "max-sm:sr-only"}>{label}</span>{#if active > 0}{" "}<span class="tabular-nums" aria-hidden="true">{active}</span>{/if}
      </Button>
    {/snippet}
  </Popover.Trigger>
  <Popover.Content align="start" class="w-80 space-y-4">
    {@render children()}
    {#if onClear && active > 0}<Button variant="ghost" size="sm" class="-mx-2.5 -mb-1" onclick={onClear}>Clear filters</Button>{/if}
  </Popover.Content>
</Popover.Root>
