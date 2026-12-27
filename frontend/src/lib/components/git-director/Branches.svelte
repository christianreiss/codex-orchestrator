<script lang="ts">
  /** "feature → main", or only "→ main". The arrow is drawn: the console's fonts have none, so every computer would pick its own. */
  import ArrowRight from "@lucide/svelte/icons/arrow-right";
  let { from, into }: { from?: string | null; into?: string | null } = $props();
</script>

{from}{#if into}<ArrowRight class={["inline h-3.5 w-3.5 align-[-0.15em] text-muted-foreground", from ? "mx-1.5" : "mr-1.5"]} aria-hidden="true" /><span class="sr-only">{" → "}</span>{into}{/if}
