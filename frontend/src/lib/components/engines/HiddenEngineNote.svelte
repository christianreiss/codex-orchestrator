<script lang="ts">
  /** Why a list is shorter than the data: rows of a switched-off engine are kept on the server and shown nowhere but on Engines. */
  import { resolve } from "$app/paths";

  let { count }: { count: number } = $props();
</script>

{#if count > 0}
  <p class="text-body-sm text-muted-foreground" role="status">
    {count} {count === 1 ? "item" : "items"} from switched-off engines {count === 1 ? "is" : "are"} hidden. <a class="link" href={resolve("engines")}>Open Engines</a>
  </p>
{/if}
