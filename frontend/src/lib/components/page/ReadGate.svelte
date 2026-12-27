<script lang="ts">
  /**
   * What stands in the place of a page's parts when nothing of it arrived, for one reason: the refusal or
   * the failure, once, with one Retry (DESIGN.md INT-7). With any answer the parts speak for themselves.
   */
  import type { Snippet } from "svelte";
  import { sharedDenial, sharedFailure } from "#lib/api/access-denied.ts";
  import StateBlock from "./StateBlock.svelte";

  type Read = { isError: boolean; isFetching: boolean; data: unknown; error: unknown; refetch: () => unknown };
  type Props = {
    /** Names the page's content: "Could not load <what>: …". */
    what: string;
    /** Two or more reads the parts make anyway, so this asks for nothing extra. */
    reads: readonly Read[];
    children: Snippet;
  };
  let { what, reads, children }: Props = $props();
  const refusal = $derived(sharedDenial(reads));
  const failure = $derived(sharedFailure(reads));
</script>

{#if refusal}<StateBlock state="denied" capability={refusal.capability} />
{:else if failure}<StateBlock state="error" message={`Could not load ${what}: ${failure}`} onRetry={() => { for (const read of reads) void read.refetch(); }} busy={reads.some((read) => read.isFetching)} />
{:else}{@render children()}{/if}
