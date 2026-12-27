<script lang="ts">
  /**
   * Why requests get no answer, or not the intended one, with the ways out: another engine (the editor
   * opens with it chosen), or the switch or key that is missing. Nothing while all is well.
   */
  import { resolve } from "$app/paths";
  import type { ApiBackendEngine, ApiSurfaceRow } from "#lib/api/types.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { cn } from "#lib/utils/cn.ts";
  import { BACKEND_LABEL } from "./connection";
  import type { BackendSummary } from "./gateway-model";
  import { providerKeysPath } from "./tabs";

  type Props = {
    /** Names the key or API for assistive tech. */
    target: string;
    summary: BackendSummary;
    surface: ApiSurfaceRow | undefined;
    /** An engine that could answer while nobody does; offered as a button. */
    alternative?: ApiBackendEngine;
    onAnswerWith?: (engine: ApiBackendEngine) => void;
    /** Nobody is affected (no app key uses it, and the engine is off on purpose): said without colour and buttons. */
    quiet?: boolean;
    class?: string;
  };
  let { target, summary, surface, alternative, onAnswerWith, quiet = false, class: className }: Props = $props();
  const engine = $derived(summary.unanswered && onAnswerWith ? alternative : undefined);
</script>

{#if summary.warning}
  <div class={cn("relative z-10 space-y-1.5", className)}>
    <p class={cn("text-body-sm", quiet ? "text-muted-foreground" : "text-warning")}>{summary.warning}</p>
    {#if !quiet && (engine || summary.fix)}
      <div class="flex flex-wrap items-center gap-2">
        {#if engine}<Button variant="outline" size="sm" aria-label={`Answer with ${BACKEND_LABEL[engine]}…: ${target}`} onclick={() => onAnswerWith?.(engine)}>Answer with {BACKEND_LABEL[engine]}…</Button>{/if}
        {#if summary.fix === "engines"}<Button variant={engine ? "ghost" : "outline"} size="sm" href={resolve("engines")}>Open Engines</Button>
        {:else if summary.fix === "provider-keys" && surface?.provider}<Button variant={engine ? "ghost" : "outline"} size="sm" href={resolve(providerKeysPath(surface.provider).slice(1))}>Open {surface.provider_label} keys</Button>{/if}
      </div>
    {/if}
  </div>
{/if}
