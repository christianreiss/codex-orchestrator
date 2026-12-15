<script lang="ts">
  /**
   * What an import of the earlier board did, or would do in a preview: cards
   * created, updated and unchanged, each conflict with its reason, renumbered
   * cards, and the leases it carries over with when they lapse. Conflicts are
   * named in words, never coloured alone.
   */
  import * as Table from "#lib/components/ui/table/index.ts";
  import { formatDateTime } from "#lib/utils/format.ts";
  import type { ImportReport } from "#lib/api/board.ts";

  let { report, preview, nameOf }: { report: ImportReport; preview: boolean; nameOf: (id: string) => string } = $props();
  const counts = $derived(report.counts);
</script>

<div class="space-y-3 text-body-sm">
  <dl class="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-3 gap-y-1">
    <dt class="text-muted-foreground">{preview ? "Would create" : "Created"}</dt><dd class="tabular-nums">{counts.cards_created} {counts.cards_created === 1 ? "card" : "cards"}{counts.boards_created ? `, ${counts.boards_created} board` : ""}</dd>
    <dt class="text-muted-foreground">{preview ? "Would update" : "Updated"}</dt><dd class="tabular-nums">{counts.cards_updated}</dd>
    <dt class="text-muted-foreground">Unchanged</dt><dd class="tabular-nums">{counts.cards_unchanged}</dd>
    <dt class="text-muted-foreground">Conflicts</dt><dd class="tabular-nums">{counts.conflicts}</dd>
    <dt class="text-muted-foreground">Leases carried over</dt><dd class="tabular-nums">{counts.leases_created}</dd>
  </dl>
  {#if report.conflicts.length}
    <Table.Root>
      <caption class="sr-only">Conflicts</caption>
      <Table.Header><Table.Row><Table.Head class="w-20 text-right">Card</Table.Head><Table.Head>Reason</Table.Head></Table.Row></Table.Header>
      <Table.Body>
        {#each report.conflicts as conflict, index (index)}
          <Table.Row><Table.Cell class="text-right tabular-nums">{conflict.number === null ? "—" : `#${conflict.number}`}</Table.Cell><Table.Cell class="break-words">{conflict.message}</Table.Cell></Table.Row>
        {/each}
      </Table.Body>
    </Table.Root>
  {/if}
  {#if report.renumbered.length}
    <p>Renumbered: {report.renumbered.map((entry) => `#${entry.old_number} → #${entry.new_number}`).join(", ")}. Their old todo ids no longer resolve.</p>
  {/if}
  {#if report.leases.length}
    <ul class="space-y-1">
      {#each report.leases as lease (lease.lease_id)}
        <li>#{lease.number} · {nameOf(lease.holder_id)}{lease.lapses_at ? ` · lapses ${formatDateTime(lease.lapses_at)} unless its holder reconnects` : " · connected"}</li>
      {/each}
    </ul>
  {/if}
</div>
