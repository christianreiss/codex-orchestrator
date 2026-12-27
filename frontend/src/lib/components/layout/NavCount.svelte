<script lang="ts">
  /**
   * A count on a navigation entry: a pill at the end of a sidebar row, a dot on the icon of the rail,
   * a small pill on the phone's tab. The amber mark is a call to action (operator rule C1), so callers
   * pass 0 unless this operator can act; `quiet` is a plain number for something that is only worth
   * knowing. The words belong to the link's name; the mark itself is decoration. A dot has no number to
   * read, so it takes the darker amber, which stands out from the canvas by itself (ACC-2).
   */
  import { shellLayout } from "./shell.svelte";

  type Props = { count: number; label: string; variant?: "rail" | "tab"; quiet?: boolean; testId: string };
  let { count, label, variant = "rail", quiet = false, testId }: Props = $props();
  const shown = $derived(count > 99 ? "99+" : String(count));
</script>

{#if count > 0}
  <span class="sr-only">({label})</span>
  {#if quiet}
    {#if !shellLayout.rail}<span class="ml-auto mr-2.5 shrink-0 text-body-sm font-normal tabular-nums text-muted-foreground" aria-hidden="true" data-testid="{testId}-nav-count">{shown}</span>{/if}
  {:else if variant === "tab"}
    <span class="absolute left-1/2 top-1 ml-1.5 grid h-[18px] min-w-[18px] place-items-center rounded-full bg-attention px-1 text-caption font-semibold leading-none tabular-nums text-attention-foreground ring-2 ring-canvas @max-[19.5rem]:hidden" aria-hidden="true" data-testid="{testId}-tab-badge">{shown}</span>
    <!-- Icon-only tab bar (large text on a narrow phone): no room for the number, so a dot; the count stays in the name. -->
    <span class="absolute left-1/2 top-[6px] ml-[6px] hidden h-[10px] w-[10px] rounded-full bg-warning ring-2 ring-canvas @max-[19.5rem]:block" aria-hidden="true" data-testid="{testId}-tab-dot"></span>
  {:else if shellLayout.rail}
    <span class="absolute right-1 top-1 h-2 w-2 rounded-full bg-warning ring-2 ring-canvas" aria-hidden="true"></span>
  {:else}
    {#key count}<span class="ml-auto mr-2 grid h-5 min-w-5 shrink-0 animate-bump place-items-center rounded-full bg-attention px-1.5 text-caption font-semibold tabular-nums text-attention-foreground" aria-hidden="true" data-testid="{testId}-nav-badge">{shown}</span>{/key}
  {/if}
{/if}
