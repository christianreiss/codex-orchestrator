<script lang="ts">
  /**
   * The ledger: what the plan created and whether it is cleaned up. An uncleared
   * entry is plain information, never a count or a tone (C1). The state filter is
   * URL state (`ledger=`), kept by the page; rows stack below 640 px.
   */
  import { DataTable } from "#lib/components/page/index.ts";
  import * as Table from "#lib/components/ui/table/index.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import type { PlanLedgerEntry } from "#lib/api/plans.ts";
  import { filterLedger, ledgerStateWord, LEDGER_FILTERS } from "./plan-model.ts";
  import HostName from "#lib/components/page/HostName.svelte";

  type Props = { ledger: PlanLedgerEntry[]; filter: string; onFilter: (value: string) => void; hostName: (id: number | null) => string | null };
  let { ledger, filter, onFilter, hostName }: Props = $props();
  const rows = $derived(filterLedger(ledger, filter));
</script>

<div class="space-y-2">
  <div class="flex flex-wrap items-center gap-2">
    <SimpleSelect aria-label="Ledger state" value={filter} options={LEDGER_FILTERS} onValueChange={onFilter} class="w-44" />
    <span class="text-body-sm text-muted-foreground">{rows.length} of {ledger.length} {ledger.length === 1 ? "entry" : "entries"}</span>
  </div>
  <DataTable items={rows} reflow caption="Ledger" filtered={!!filter} onClearFilters={() => onFilter("")} emptyTitle="Nothing recorded" emptyDescription="Worktrees, branches, containers and claims the plan creates are listed here." key={(entry) => entry.id}>
    {#snippet head()}<Table.Head>Kind</Table.Head><Table.Head>Locator</Table.Head><Table.Head>Host</Table.Head><Table.Head>State</Table.Head><Table.Head>Origin</Table.Head><Table.Head>Verification</Table.Head>{/snippet}
    {#snippet row(entry)}
      <Table.Row>
        <Table.Cell>{entry.kind.replace(/_/g, " ")}</Table.Cell>
        <Table.Cell class="break-all font-mono text-body-sm">{entry.locator}{#if entry.purpose}<span class="block font-sans text-muted-foreground">{entry.purpose}</span>{/if}</Table.Cell>
        <Table.Cell>{#if entry.host_id !== null}{@const name = hostName(entry.host_id)}{#if name}<HostName {name} />{:else}Host {entry.host_id}{/if}{:else}Server{/if}</Table.Cell>
        <Table.Cell>{ledgerStateWord(entry)}</Table.Cell>
        <Table.Cell>{entry.origin === "auto" ? "Recorded automatically" : "Recorded by agent"}</Table.Cell>
        <Table.Cell class="[overflow-wrap:anywhere]">{#if entry.verification}{entry.verification.method === "server" ? "Verified by the server" : "Attested by agent"}{:else}—{/if}</Table.Cell>
      </Table.Row>
    {/snippet}
  </DataTable>
</div>
