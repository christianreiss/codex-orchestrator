<script lang="ts">
  /** What is known about one stored key: when requests try it, where it goes, its last error and its monthly credit. */
  import { Fact, Facts, Timestamp } from "#lib/components/page/index.ts";
  import type { ProviderKey, ProviderKeyProvider } from "#lib/api/types.ts";
  import { apiOrder, displayOrder, formatCents, isUsable, ordinal, resetDay } from "./provider-key-model";

  type Props = { key: ProviderKey; provider: ProviderKeyProvider; /** All keys of the provider. */ keys: readonly ProviderKey[] };
  let { key, provider, keys }: Props = $props();

  const position = $derived(apiOrder(keys, provider).findIndex((entry) => entry.id === key.id));
  const plain = $derived(displayOrder(keys).filter((entry) => !entry.credit));
  const order = $derived(
    position >= 0 ? `${ordinal(position + 1)} to be tried`
      : key.state === "paused" ? "Not tried while paused"
      : isUsable(key) ? `Not used by ${provider.base_path ?? "its API"}, which spends monthly credit only`
      : "Not tried: the provider rejects it",
  );
  const rank = $derived(key.credit ? "Keys with a credit go by renewal date" : plain.length > 1 ? `Number ${plain.findIndex((entry) => entry.id === key.id) + 1} of ${plain.length} keys without a credit` : "");
</script>

<div data-testid="provider-key-detail">
  <Facts label={`Details of ${key.label}`} class="border-t">
    <Fact label="Order">{order}{#if rank}<span class="block text-body-sm text-muted-foreground">{rank}</span>{/if}</Fact>
    <Fact label="Address"><code class="font-mono text-body-sm [overflow-wrap:anywhere]">{key.effective_base_url ?? provider.default_base_url}</code>{#if key.base_url}<span class="block text-body-sm text-muted-foreground">Your own setting</span>{/if}</Fact>
    <Fact label="Last used"><Timestamp value={key.last_used_at} fallback="Never" /></Fact>
    {#if key.last_error_at}<Fact label="Last error">{key.last_error_reason ?? (key.last_error_status ? `HTTP ${key.last_error_status}` : "Unknown error")}, <Timestamp value={key.last_error_at} /></Fact>{/if}
    {#if key.credit}
      {@const credit = key.credit}
      <Fact label="Monthly credit">{formatCents(credit.amount_cents)}, {resetDay(credit.period_start)} to {resetDay(credit.next_reset_at)}<span class="block text-body-sm text-muted-foreground">Renews on day {credit.reset_day} at 00:00 UTC</span></Fact>
      <Fact label="Spent">
        About {formatCents(credit.spent_cents)}
        <span class="block text-body-sm text-muted-foreground">
          Estimated from the answers this server passed on.
          {#if credit.unmetered_requests > 0}{credit.unmetered_requests} {credit.unmetered_requests === 1 ? "answer" : "answers"} without readable usage, so at least this much.{/if}
          {#if credit.unpriced_model}{credit.unpriced_model} has no known price and counts at the provider's highest rate.{/if}
          {#if credit.provider_refused_at}{provider.label} refused a request for a used-up credit <Timestamp value={credit.provider_refused_at} />.{/if}
          {#if credit.adjusted_at}Corrected or changed <Timestamp value={credit.adjusted_at} />.{/if}
        </span>
      </Fact>
    {/if}
  </Facts>
</div>
