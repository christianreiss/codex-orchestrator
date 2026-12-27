<script lang="ts">
  /** What a confirmed change does, one short sentence each; `warning` stands above for the riskiest case only. */
  let { items, warning = null }: { items: readonly string[]; warning?: string | null } = $props();
</script>

{#if warning}<p role="alert" class="rounded-lg bg-warning-muted px-3 py-2 text-body-sm font-medium text-warning-muted-foreground">{warning}</p>{/if}
<ul class="list-disc space-y-1.5 pl-5 text-body-sm text-muted-foreground">
  {#each items as item (item)}<li>{item}</li>{/each}
</ul>
