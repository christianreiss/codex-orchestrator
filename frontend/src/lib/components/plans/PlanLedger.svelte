<script lang="ts">
  /** What the plan created and whether it is gone again. Something left is plain information, never a count or a colour (C1). */
  import type { PlanLedgerEntry } from "#lib/api/plans.ts";
  import { SegmentedControl } from "#lib/components/page/index.ts";
  import HostName from "#lib/components/page/HostName.svelte";
  import { filterLedger, ledgerKind, ledgerWords, LEDGER_FILTERS } from "./plan-model.ts";

  /** `filter` is the page's `ledger=` in the address. */
  type Props = { ledger: PlanLedgerEntry[]; filter: string; onFilter: (value: string) => void; hostName: (id: number | null) => string | null };
  let { ledger, filter, onFilter, hostName }: Props = $props();
  const rows = $derived(filterLedger(ledger, filter));
</script>

{#if !ledger.length}
  <p class="text-body text-muted-foreground">The plan created nothing yet.</p>
{:else}
  <SegmentedControl label="Show resources" options={LEDGER_FILTERS} value={filter as (typeof LEDGER_FILTERS)[number]["value"]} onChange={onFilter} compact />
  <ul class="divide-y text-body" aria-label="Resources">
    {#each rows as entry (entry.id)}
      {@const host = hostName(entry.host_id)}
      <li class="py-2">
        <div class="flex flex-wrap items-baseline justify-between gap-x-4"><span class="min-w-0 break-all font-mono text-body-sm">{entry.locator}</span><span class="text-body-sm">{ledgerWords(entry)}</span></div>
        <p class="fact-line text-body-sm text-muted-foreground">
          <span>{ledgerKind(entry.kind)}</span>
          {#if entry.purpose}<span class="min-w-0 [overflow-wrap:anywhere]">{entry.purpose}</span>{/if}
          <span class="min-w-0">{#if entry.host_id === null}On the server{:else if host}<HostName name={host} />{:else}Host {entry.host_id}{/if}</span>
          {#if entry.origin === "auto"}<span>recorded by the server</span>{/if}
        </p>
        {#if entry.keep?.text}<p class="text-body-sm [overflow-wrap:anywhere]">{entry.keep.text}</p>{/if}
      </li>
    {:else}<li class="py-2 text-muted-foreground">Nothing in this state.</li>{/each}
  </ul>
{/if}
