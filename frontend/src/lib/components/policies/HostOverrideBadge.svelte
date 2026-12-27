<script lang="ts">
  /**
   * Scope of a fleet setting: how many hosts keep their own value. An override is a deliberate choice
   * per host, so this is plain information; when every host follows the fleet there is nothing to say.
   */
  let { count, noun = "override" }: { count?: number | null; noun?: string } = $props();
</script>

{#if count != null && count > 0}
  <p
    data-testid="host-override-badge"
    class="text-body-sm text-foreground"
    aria-label={`${count} ${count === 1 ? "host has" : "hosts have"} ${count === 1 ? `its own ${noun}` : `their own ${noun}s`}`}
  >{count} {count === 1 ? "host keeps its" : "hosts keep their"} own value</p>
{/if}
