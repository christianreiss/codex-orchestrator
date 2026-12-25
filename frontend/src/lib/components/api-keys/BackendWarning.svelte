<script lang="ts">
  /**
   * Why requests get no answer, or not the intended one, with the way to the
   * fix: another engine (the editor, with that engine chosen) or the switch or
   * key that is missing. Nothing while all is well.
   */
  import { resolve } from "$app/paths";
  import type { ApiBackendEngine, ApiSurfaceRow } from "#lib/api/types.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { cn } from "#lib/utils/cn.ts";
  import { WarningIcon } from "#lib/verdict/tone-icons.ts";
  import { BACKEND_LABEL } from "./connection";
  import type { BackendSummary } from "./gateway-model";
  import { providerKeysPath } from "./tabs";

  type Props = {
    /** Names the key or API for assistive tech. */
    target: string;
    summary: BackendSummary;
    surface: ApiSurfaceRow | undefined;
    /** An engine that could answer while this backend cannot; offered as a button. */
    alternative?: ApiBackendEngine;
    onAnswerWith?: (engine: ApiBackendEngine) => void;
    class?: string;
  };
  let { target, summary, surface, alternative, onAnswerWith, class: className }: Props = $props();
  const engine = $derived(summary.unanswered ? alternative : undefined);
</script>

{#if summary.warning}
  <div class={cn("grid justify-items-start gap-1", className)}>
    <p class="flex items-start gap-1.5 text-caption text-warning">
      <WarningIcon class="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      <span>
        {summary.warning}
        {#if summary.fix === "engines"}<a class="underline underline-offset-2" href={resolve("engines")}>Open Engines</a>
        {:else if summary.fix === "provider-keys" && surface?.provider}<a class="underline underline-offset-2" href={resolve(providerKeysPath(surface.provider).slice(1))}>Open {surface.provider_label} keys</a>{/if}
      </span>
    </p>
    {#if engine && onAnswerWith}
      <Button variant="outline" size="sm" aria-label={`Answer with ${BACKEND_LABEL[engine]}…: ${target}`} onclick={() => onAnswerWith(engine)}>Answer with {BACKEND_LABEL[engine]}…</Button>
    {/if}
  </div>
{/if}
