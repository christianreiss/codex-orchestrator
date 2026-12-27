<script lang="ts">
  /** First and next page of a list the server pages by cursor; nothing while everything fits on one. */
  import { Button } from "#lib/components/ui/button/index.ts";
  let { cursor, next, onPage, busy = false }: { cursor: string | undefined; next: string | number | null | undefined; onPage: (cursor: string) => void; busy?: boolean } = $props();
</script>

{#if cursor || next != null}
  <nav class="flex gap-2" aria-label="Pages">
    {#if cursor}<Button variant="ghost" size="sm" disabled={busy} onclick={() => onPage("")}>First page</Button>{/if}
    {#if next != null}<Button variant="outline" size="sm" disabled={busy} onclick={() => onPage(String(next))}>Next page</Button>{/if}
  </nav>
{/if}
