<script lang="ts">
  /**
   * One muted caption under an account's usage: the server's pace mark for that account
   * ("Behind linear pace by 12 points · 48 points expire at reset"). Nothing when the account
   * is not counted or the server has no pace yet. Shares the `["accounts","pace"]` query.
   */
  import { paceQuery } from "$lib/api/accounts";
  import { cn } from "$lib/utils/cn";
  import { accountMark } from "./pace";

  let { engine, accountId, class: className }: { engine: string; accountId: number; class?: string } = $props();
  const query = paceQuery();
  const text = $derived(accountMark($query.data, engine, accountId));
</script>

{#if text}<p class={cn("mt-0.5 text-caption text-muted-foreground", className)} data-testid="pace-mark">{text}</p>{/if}
