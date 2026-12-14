<script lang="ts">
  /**
   * Scope of a fleet setting: either "every host follows it" or how many hosts
   * keep their own value. An override is a deliberate per-host choice, so this is
   * plain information, not a warning, and it links nowhere: the Hosts list has no
   * overrides filter. `count` is undefined while unknown (loading, no read
   * access), in which case nothing is claimed.
   */
  let { count, noun = "override" }: { count?: number | null; noun?: string } = $props();
</script>

{#if count != null}
  {#if count > 0}
    <span
      data-testid="host-override-badge"
      class="text-caption text-muted-foreground"
      aria-label={`${count} ${count === 1 ? "host has" : "hosts have"} ${count === 1 ? `its own ${noun}` : `their own ${noun}s`}`}
    >{count} {count === 1 ? "host has" : "hosts have"} their own value</span>
  {:else}
    <span data-testid="host-override-none" class="text-caption text-muted-foreground">Every host follows this</span>
  {/if}
{/if}
