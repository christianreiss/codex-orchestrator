<script lang="ts">
  /**
   * A key's monthly credit: what is used of it, the day it renews at the other end, and a thin bar under
   * both. The amount is this server's own estimate, which the tooltip explains; used up is said in words,
   * and coloured only when nothing else answers (`calm`).
   */
  import type { ProviderKeyCredit } from "#lib/api/types.ts";
  import { InfoTip } from "#lib/components/ui/tooltip/index.ts";
  import { cn } from "#lib/utils/cn.ts";
  import { creditBar, creditCalibrationNotes, formatCents } from "./provider-key-model";

  let { credit, keyName, calm = false }: { credit: ProviderKeyCredit; keyName: string; calm?: boolean } = $props();

  const bar = $derived(creditBar(credit));
  const tone = $derived(calm ? "primary" : bar.tone);
  const FILL = { primary: "bg-primary", warning: "bg-warning", destructive: "bg-destructive" } as const;
</script>

<InfoTip class="relative z-10 w-full" label={`Monthly credit of ${keyName}: ${bar.label}`}>
  <span class="grid w-full gap-1" data-testid="credit-cell">
    <span class="flex items-baseline justify-between gap-3">
      <span class={cn("text-body-sm tabular-nums", tone === "destructive" && "text-destructive")}>{bar.text}</span>
      <span class="whitespace-nowrap text-caption text-muted-foreground">{bar.resets}</span>
    </span>
    <span class="block h-1.5 overflow-hidden rounded-full bg-muted-foreground/15"><span class={cn("block h-full rounded-full transition-[width] duration-300", FILL[tone])} style="width: {bar.percentUsed}%"></span></span>
  </span>
  {#snippet content()}
    <div class="space-y-1.5 text-body-sm">
      <p>{formatCents(credit.spent_cents)} of {formatCents(credit.amount_cents)} spent, estimated from the answers this server passed on. Use elsewhere is not counted.</p>
      {#if credit.unmetered_requests > 0}<p>{credit.unmetered_requests} {credit.unmetered_requests === 1 ? "answer" : "answers"} without readable usage, so at least this much.</p>{/if}
      {#if credit.unpriced_model}<p>{credit.unpriced_model} has no known price and counts at the provider's highest rate.</p>{/if}
      {#if credit.provider_refused_at}<p>The provider refused a request because the credit is used up.</p>{/if}
      {#each creditCalibrationNotes(credit) as note (note)}<p>{note}</p>{/each}
    </div>
  {/snippet}
</InfoTip>
