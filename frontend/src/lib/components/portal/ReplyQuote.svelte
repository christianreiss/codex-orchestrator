<script lang="ts">
  /** `label` and `missing` name a quoted question instead of a reply (an operator message that answered it). */
  let { name, text, onjump, label, missing }: { name?: string; text?: string; onjump?: () => void; label?: string; missing?: string } = $props();
</script>
{#if onjump}<button type="button" class="mb-3 block min-h-11 w-full min-w-0 rounded border bg-background p-2 text-left text-caption hover:bg-muted" onclick={onjump}>
    <span class="block font-medium">{label ?? `Reply to ${name}`}</span><span class="line-clamp-2 break-words text-muted-foreground">{text}</span>
  </button>
{:else}<p class="mb-3 rounded border bg-background p-2 text-caption text-muted-foreground">{missing ?? "Reply to an earlier message · Load earlier history to see the original."}</p>{/if}
