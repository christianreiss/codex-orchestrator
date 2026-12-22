<script lang="ts">
  /** Who answers, in two lines: the engine (with its persona dot) or the provider's API key, and what that costs. */
  import KeyRound from "@lucide/svelte/icons/key-round";
  import type { BackendSummary } from "./gateway-model";

  type Props = {
    summary: BackendSummary;
    /** Whose choice it is ("Follows API", "Own choice", "Default"). */
    origin?: string;
  };
  let { summary, origin }: Props = $props();
</script>

<span class="flex min-w-0 items-start gap-2 text-left">
  <span class="flex h-5 w-4 shrink-0 items-center justify-center" aria-hidden="true">
    {#if summary.engine}
      <span class="h-2.5 w-2.5 rounded-full" style:background-color={`hsl(var(--persona-${summary.engine}))`}></span>
    {:else}
      <KeyRound class="h-3.5 w-3.5 text-muted-foreground" />
    {/if}
  </span>
  <span class="min-w-0">
    <span class="block text-body-sm font-medium text-foreground">{summary.title}</span>
    <span class="block text-caption text-muted-foreground [overflow-wrap:anywhere]">{[summary.detail, origin].filter(Boolean).join(" · ")}</span>
  </span>
</span>
