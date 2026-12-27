<script lang="ts">
  /** What the live steps of an import do not say: each conflict with its reason, cards with a new number, and the leases that came along. */
  import type { ImportReport } from "#lib/api/board.ts";
  import { formatDateTime } from "#lib/utils/format.ts";

  let { report, preview, nameOf }: { report: ImportReport; preview: boolean; nameOf: (id: string) => string } = $props();
</script>

{#if report.conflicts.length || report.renumbered.length || report.leases.length}
  <div class="space-y-4">
    {#if report.conflicts.length}
      <section aria-label="Conflicts">
        <h4 class="section-label">To check</h4>
        <ul class="mt-1 divide-y text-body">
          {#each report.conflicts as conflict, index (index)}<li class="py-2 [overflow-wrap:anywhere]">{#if conflict.number !== null}<span class="mr-2 tabular-nums text-muted-foreground">#{conflict.number}</span>{/if}{conflict.message}</li>{/each}
        </ul>
      </section>
    {/if}
    {#if report.renumbered.length}
      <section aria-label="New numbers">
        <h4 class="section-label">{preview ? "Would get a new number" : "New number"}</h4>
        <p class="mt-1 text-body tabular-nums">{report.renumbered.map((entry) => `#${entry.old_number} → #${entry.new_number}`).join(", ")}</p>
        <p class="text-body-sm text-muted-foreground">Their old to-do ids no longer work.</p>
      </section>
    {/if}
    {#if report.leases.length}
      <section aria-label="Leases">
        <h4 class="section-label">{preview ? "Leases that would come along" : "Leases that came along"}</h4>
        <ul class="mt-1 divide-y text-body">
          {#each report.leases as lease (lease.lease_id)}<li class="py-2 [overflow-wrap:anywhere]"><span class="mr-2 tabular-nums text-muted-foreground">#{lease.number}</span>{nameOf(lease.holder_id)} <span class="text-body-sm text-muted-foreground">{lease.lapses_at ? `· hold ends ${formatDateTime(lease.lapses_at)} unless its holder reconnects` : "· connected"}</span></li>{/each}
        </ul>
      </section>
    {/if}
  </div>
{/if}
