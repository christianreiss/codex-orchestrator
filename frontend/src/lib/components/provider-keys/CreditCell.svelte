<script lang="ts">
  /**
   * A provider key's monthly API credit as one bar: full when nothing is
   * spent, empty when used up, then one caption line ("$143 of $200 left ·
   * resets 12 Dec"). The same track and figure-inside-the-bar markup as
   * `accounts/UsageCell.svelte`, but it counts down: this is what is left. The
   * amount is this server's estimate from the answers it forwarded (INT-6), and
   * the tooltip says so; used up is said in words, not by colour alone (VIS-4).
   * A key without a credit shows no bar.
   */
  import type { ProviderKeyCredit } from "#lib/api/types.ts";
  import { InfoTip } from "#lib/components/ui/tooltip/index.ts";
  import { cn } from "#lib/utils/cn.ts";
  import { creditBar, creditCalibrationNotes, formatCents } from "./provider-key-model";

  type Props = { credit: ProviderKeyCredit | null | undefined; keyName: string };
  let { credit, keyName }: Props = $props();

  const bar = $derived(credit ? creditBar(credit) : null);
  const fill = $derived(bar?.tone === "destructive" ? "bg-destructive" : bar?.tone === "warning" ? "bg-warning" : "bg-primary");
  const onFill = $derived(bar?.tone === "destructive" ? "text-destructive-foreground" : bar?.tone === "warning" ? "text-warning-foreground" : "text-primary-foreground");
  const figure = $derived(bar ? `${bar.percentLeft}%` : "");
  const notes = $derived(credit ? creditCalibrationNotes(credit) : []);
</script>

<div class="w-full sm:w-52" data-testid="credit-cell">
  {#if !credit || !bar}
    <span class="text-body-sm text-muted-foreground">No monthly credit</span>
  {:else}
    <InfoTip class="w-full" label={`Monthly credit of ${keyName}: ${figure} ${bar.label}`}>
      <span class="grid w-full gap-0.5">
        <span class="sr-only">Monthly credit of {keyName}:</span>
        <span class="relative h-5 min-w-0 overflow-hidden rounded bg-muted-foreground/15">
          <span class={cn("absolute inset-y-0 left-0", fill)} style="width: {bar.percentLeft}%"></span>
          <span class="relative flex h-full items-center px-1.5 text-caption font-semibold tabular-nums text-foreground">{figure}</span>
          {#if bar.percentLeft > 0}
            <span class="absolute inset-y-0 left-0 overflow-hidden" style="width: {bar.percentLeft}%" aria-hidden="true">
              <span class={cn("flex h-full items-center px-1.5 text-caption font-semibold tabular-nums before:content-[attr(data-figure)]", onFill)} style="width: {10000 / bar.percentLeft}%" data-figure={figure}></span>
            </span>
          {/if}
        </span>
        <span class="text-caption text-muted-foreground">
          {#if bar.state}<span class="font-medium text-destructive">{bar.state}</span>{" · "}{/if}{bar.text}
        </span>
      </span>
      {#snippet content()}
        <div class="grid gap-1">
          <p>{formatCents(credit.spent_cents)} spent of {formatCents(credit.amount_cents)} this cycle: an estimate by this server from the usage of the answers it forwarded, priced with a dated price table. Usage outside this gateway is not counted.</p>
          {#if credit.unmetered_requests > 0}<p>{credit.unmetered_requests} {credit.unmetered_requests === 1 ? "answer" : "answers"} without readable usage: the spend is at least this.</p>{/if}
          {#if credit.unpriced_model}<p>{credit.unpriced_model} is not in the price table and was priced at the provider's most expensive rate.</p>{/if}
          {#if credit.provider_refused_at}<p>The provider refused a request because the credit is used up.</p>{/if}
          {#each notes as note (note)}<p>{note}</p>{/each}
        </div>
      {/snippet}
    </InfoTip>
  {/if}
</div>
