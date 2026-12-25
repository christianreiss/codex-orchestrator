<script lang="ts">
  /**
   * The Answered by column of the key list: read first, edit on a click. The
   * whole summary is the button; a backend that cannot answer says so below it.
   */
  import ArrowRight from "@lucide/svelte/icons/arrow-right";
  import Pencil from "@lucide/svelte/icons/pencil";
  import type { ApiBackendEngine, ApiSurfaceRow } from "#lib/api/types.ts";
  import BackendSummaryView from "./BackendSummary.svelte";
  import BackendWarning from "./BackendWarning.svelte";
  import { summaryPhrase, type BackendSummary } from "./gateway-model";

  type Props = {
    id: string;
    /** Names the row for assistive tech, e.g. "GrowBuddy". */
    target: string;
    summary: BackendSummary;
    origin?: string;
    surface: ApiSurfaceRow | undefined;
    /** Why it cannot be edited; the cell is then plain text. */
    disabledReason?: string | null;
    onEdit: () => void;
    /** An engine that could answer while this backend cannot; offered beside the warning. */
    alternative?: ApiBackendEngine;
    onAnswerWith?: (engine: ApiBackendEngine) => void;
  };
  let { id, target, summary, origin, surface, disabledReason = null, onEdit, alternative, onAnswerWith }: Props = $props();
</script>

<div class="flex min-w-0 max-w-sm items-start gap-2">
  <ArrowRight class="mt-2 h-4 w-4 shrink-0 text-muted-foreground max-sm:hidden" aria-hidden="true" />
  <div class="min-w-0">
    {#if disabledReason}
      <div {id} class="px-2 py-1" title={disabledReason}><BackendSummaryView {summary} {origin} /></div>
    {:else}
      <button
        type="button"
        {id}
        class="flex min-h-9 max-w-full items-start gap-3 rounded-md px-2 py-1 transition-colors hover:bg-accent focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-11"
        aria-label={`Change who answers ${target}: ${summaryPhrase(summary)}${origin ? `, ${origin}` : ""}`}
        onclick={onEdit}
      >
        <BackendSummaryView {summary} {origin} />
        <Pencil class="mt-1 h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
      </button>
    {/if}
    <BackendWarning class="px-2 pb-1" {target} {summary} {surface} alternative={disabledReason ? undefined : alternative} {onAnswerWith} />
  </div>
</div>
