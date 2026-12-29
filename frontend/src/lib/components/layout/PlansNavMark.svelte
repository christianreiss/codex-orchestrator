<script lang="ts">
  /**
   * The Plans entry's sign of life: a circle that turns while an agent is on at least one plan. It asks for
   * nothing, so it is no count and never amber (NAV-1). It reads the status the entry itself depends on
   * (`plans-nav.ts`), which `plans.changed` refreshes when an agent comes or goes.
   */
  import { StatusDot } from "#lib/components/page/index.ts";
  import { usePlansNav } from "./plans-nav.ts";
  import { shellLayout } from "./shell.svelte";

  let { variant = "rail" }: { variant?: "rail" | "menu" } = $props();
  const plans = usePlansNav();
  const corner = $derived(variant === "rail" && shellLayout.rail);
</script>

{#if plans.working > 0}
  <span class="sr-only">({plans.working === 1 ? "1 plan in progress" : `${plans.working} plans in progress`})</span>
  <span class={corner ? "absolute right-0.5 top-0.5 rounded-full bg-canvas p-px" : "ml-auto mr-3 inline-flex shrink-0"} data-testid="plans-nav-working"><StatusDot state="progress" class={corner ? "h-3 w-3" : undefined} /></span>
{/if}
