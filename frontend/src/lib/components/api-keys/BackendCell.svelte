<script lang="ts">
  /**
   * The Backend column of the key list and of Exposed APIs: read first, edit on
   * a click. The whole summary is the button; a backend that cannot answer says
   * so below it, with the way to the fix: another engine (the same editor, with
   * that engine chosen) or the switch or key that is missing.
   */
  import { resolve } from "$app/paths";
  import ArrowRight from "@lucide/svelte/icons/arrow-right";
  import Pencil from "@lucide/svelte/icons/pencil";
  import type { ApiBackendEngine, ApiSurfaceRow } from "#lib/api/types.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { WarningIcon } from "#lib/verdict/tone-icons.ts";
  import BackendSummaryView from "./BackendSummary.svelte";
  import { summaryPhrase, type BackendSummary } from "./gateway-model";
  import { BACKEND_LABEL } from "./connection";
  import { providerKeysPath } from "./tabs";

  type Props = {
    id: string;
    /** Names the row for assistive tech, e.g. "/v1" or "GrowBuddy". */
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
        aria-label={`Edit backend of ${target}: ${summaryPhrase(summary)}${origin ? `, ${origin}` : ""}`}
        onclick={onEdit}
      >
        <BackendSummaryView {summary} {origin} />
        <Pencil class="mt-1 h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
      </button>
    {/if}
    {#if summary.warning}
      {@const engine = summary.unanswered && !disabledReason ? alternative : undefined}
      <p class="flex items-start gap-1.5 px-2 pb-1 text-caption text-warning">
        <WarningIcon class="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span>
          {summary.warning}
          {#if summary.fix === "engines"}<a class="underline underline-offset-2" href={resolve("engines")}>Open Engines</a>
          {:else if summary.fix === "provider-keys" && surface?.provider}<a class="underline underline-offset-2" href={resolve(providerKeysPath(surface.provider).slice(1))}>Open {surface.provider_label} keys</a>{/if}
        </span>
      </p>
      {#if engine && onAnswerWith}
        <Button variant="outline" size="sm" class="mx-2 mb-1" aria-label={`Answer with ${BACKEND_LABEL[engine]}…: ${target}`} onclick={() => onAnswerWith(engine)}>Answer with {BACKEND_LABEL[engine]}…</Button>
      {/if}
    {/if}
  </div>
</div>
