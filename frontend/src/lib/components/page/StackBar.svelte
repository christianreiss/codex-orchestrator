<script lang="ts">
  /**
   * A status bar: one thin bar split into parts by count (hosts online / offline / not installed,
   * agents working / waiting / idle), with the counts in words beside coloured dots underneath, so
   * colour never carries the meaning alone (ACC). The bar itself is decorative (aria-hidden); the
   * legend is the text. A part with nothing in it is left out of bar and legend; an empty total draws
   * no bar. Warning tone is for a part the operator has to act on (C1), nothing else.
   */
  import { cn } from "#lib/utils/cn.ts";
  import { stackWidths } from "./stack-bar";

  type Tone = "primary" | "warning" | "muted" | "faint";
  type Part = { id: string; label: string; count: number; tone: Tone };
  let { parts, class: className, testId }: { parts: readonly Part[]; class?: string; testId?: string } = $props();

  const widths = $derived(stackWidths(parts));
  const FILL: Record<Tone, string> = {
    primary: "bg-primary",
    warning: "bg-warning",
    muted: "bg-muted-foreground/45",
    faint: "bg-muted-foreground/15",
  };
</script>

{#if widths}
  <div class={cn("flex w-48 max-w-full flex-col gap-1", className)} data-testid={testId}>
    <div class="flex h-1.5 w-full gap-px overflow-hidden rounded-full bg-muted" aria-hidden="true">
      {#each widths as part (part.id)}
        <span class={cn("h-full first:rounded-l-full last:rounded-r-full", FILL[part.tone])} style="width: {part.width}%" data-part={part.id}></span>
      {/each}
    </div>
    <ul class="flex flex-wrap gap-x-3 gap-y-0.5 text-caption font-normal text-muted-foreground">
      {#each widths as part (part.id)}
        <li class={cn("inline-flex items-center gap-1 whitespace-nowrap", part.tone === "warning" && "font-medium text-warning")} data-part={part.id}>
          <span class={cn("h-1.5 w-1.5 shrink-0 rounded-full", FILL[part.tone])} aria-hidden="true"></span>
          <span class="tabular-nums">{part.count}</span> {part.label}
        </li>
      {/each}
    </ul>
  </div>
{/if}
