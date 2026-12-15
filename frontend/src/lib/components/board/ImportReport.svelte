<script lang="ts">
  /**
   * What an import of the earlier board did, or would do in a preview: cards
   * created, updated and unchanged, each conflict with its reason, and the
   * leases it carries over with when they lapse. A table, so the counts and
   * conflicts compare at a glance; conflicts are named, never coloured alone.
   */
  import * as Table from "#lib/components/ui/table/index.ts";
  import { formatDateTime } from "#lib/utils/format.ts";
  import type { ImportReport } from "#lib/api/board.ts";

  let { report, preview }: { report: ImportReport; preview: boolean } = $props();
</script>

<div class="space-y-3 text-body-sm">
  <dl class="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-3 gap-y-1">
    <dt class="text-muted-foreground">{preview ? "Would create" : "Created"}</dt><dd class="tabular-nums">{report.created}</dd>
    <dt class="text-muted-foreground">{preview ? "Would update" : "Updated"}</dt><dd class="tabular-nums">{report.updated}</dd>
    <dt class="text-muted-foreground">Unchanged</dt><dd class="tabular-nums">{report.unchanged}</dd>
    <dt class="text-muted-foreground">Conflicts</dt><dd class="tabular-nums">{report.conflicts.length}</dd>
  </dl>
  {#if report.conflicts.length}
    <Table.Root>
      <caption class="sr-only">Conflicts</caption>
      <Table.Header><Table.Row><Table.Head class="w-20 text-right">Card</Table.Head><Table.Head>Reason</Table.Head></Table.Row></Table.Header>
      <Table.Body>
        {#each report.conflicts as conflict, index (index)}
          <Table.Row><Table.Cell class="text-right tabular-nums">{conflict.card === null ? "—" : `#${conflict.card}`}</Table.Cell><Table.Cell class="break-words">{conflict.reason}</Table.Cell></Table.Row>
        {/each}
      </Table.Body>
    </Table.Root>
  {/if}
  {#if report.leases?.length}
    <p class="font-medium">Leases carried over</p>
    <ul class="space-y-1">
      {#each report.leases as lease (lease.card)}
        <li>#{lease.card} · {lease.holder}{lease.lapses_at ? ` · lapses ${formatDateTime(lease.lapses_at)} unless its holder reconnects` : ""}</li>
      {/each}
    </ul>
  {/if}
</div>
