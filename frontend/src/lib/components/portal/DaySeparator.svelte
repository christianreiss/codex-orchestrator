<script lang="ts">
  /** Where a new day begins in a conversation. */
  let { label }: { label: string } = $props();
</script>

<p class="mb-1 mt-7 text-center text-caption text-muted-foreground first:mt-3">{label}</p>
