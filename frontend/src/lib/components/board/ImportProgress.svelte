<script lang="ts">
  /**
   * The running board import or preview as live steps, one per project. Steps
   * come from the server's `board.import.progress` events (folded into the cache
   * by `ws/events.ts`) and from the console's own request, so they move even
   * without a live link. Renders nothing before a run starts.
   */
  import { createQuery } from "@tanstack/svelte-query";
  import LiveSteps from "#lib/components/page/LiveSteps.svelte";
  import { BOARD_IMPORT_PROGRESS_KEY } from "#lib/ws/events.ts";
  import { runSteps, type ImportRun } from "./import-progress";

  const progress = createQuery(() => ({
    queryKey: BOARD_IMPORT_PROGRESS_KEY,
    queryFn: async (): Promise<ImportRun | null> => null,
    enabled: false,
    staleTime: Infinity,
  }));
  const run = $derived(progress.data ?? null);
  const steps = $derived(runSteps(run));
</script>

{#if steps.length}
  <div aria-live="polite">
    <LiveSteps label={run?.mode === "preview" ? "Preview progress" : "Import progress"} {steps} />
  </div>
{/if}
