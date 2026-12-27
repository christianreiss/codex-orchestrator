<script lang="ts">
  /** Why a change to this row did not happen, where it was asked for, with the button that sends it again (INT-3). */
  import { Button } from "#lib/components/ui/button/index.ts";
  import { cn } from "#lib/utils/cn.ts";

  type Props = {
    text: string;
    onRetry?: () => void;
    /** "Retry <what>" is written as "Retry"; the rest names it for a screen reader. */
    retryLabel?: string;
    disabled?: boolean;
    class?: string;
  };
  let { text, onRetry, retryLabel = "Try again", disabled = false, class: className }: Props = $props();
  const loads = $derived(retryLabel.startsWith("Retry "));
</script>

<div class={cn("flex flex-wrap items-center gap-x-3 gap-y-2", className)} role="alert">
  <p class="min-w-0 text-body-sm text-destructive [overflow-wrap:anywhere]">{text}</p>
  {#if onRetry}<Button variant="outline" size="sm" aria-label={loads ? retryLabel : undefined} {disabled} onclick={onRetry}>{loads ? "Retry" : retryLabel}</Button>{/if}
</div>
