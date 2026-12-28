<script lang="ts">
  /** Who answers: a chip with engine, model and effort. One engine means no engine choice; several are grouped. */
  import Check from "@lucide/svelte/icons/check";
  import ChevronDown from "@lucide/svelte/icons/chevron-down";
  import * as Popover from "#lib/components/ui/popover/index.ts";
  import EngineMark from "#lib/components/engines/EngineMark.svelte";
  import { engineLabel } from "#lib/constants/engines.ts";
  import { modelOf } from "#lib/chat/selection.ts";
  import type { ChatEngine, Selection } from "#lib/api/chat.ts";
  import { cn } from "#lib/utils/cn.ts";

  type Props = { engines: ChatEngine[]; selection: Selection | null; onSelect: (selection: Selection) => void; label?: string; side?: "top" | "bottom" };
  let { engines, selection, onSelect, label = "Model", side = "top" }: Props = $props();
  let open = $state(false);
  const offered = $derived(engines.filter((e) => e.models.length || !e.available));
  const chosen = $derived(modelOf(engines, selection));
  const many = $derived(engines.length > 1);
  const effortLabel = (effort: string) => (effort === "xhigh" ? "Extra high" : effort[0].toUpperCase() + effort.slice(1));
  const words = $derived(chosen ? [chosen.model.label, selection?.effort ? effortLabel(selection.effort) : null].filter(Boolean).join(" · ") : "Choose a model");
  const row = "flex min-h-9 w-full items-center gap-2.5 rounded-md px-2.5 py-1.5 text-left text-body outline-hidden transition-colors duration-operator focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:text-muted-foreground pointer-coarse:min-h-11";
</script>

<Popover.Root bind:open>
  <Popover.Trigger aria-label={`${label}: ${chosen && many ? `${engineLabel(chosen.engine.engine)}, ` : ""}${words}`}
    class="inline-flex min-h-8 min-w-0 max-w-full items-center gap-1.5 rounded-full px-2.5 text-body-sm font-medium text-muted-foreground outline-hidden transition-colors duration-operator hover:bg-secondary hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-11">
    {#if chosen}<EngineMark engine={chosen.engine.engine} class="h-4 w-4 shrink-0" />{/if}<span class="min-w-0 truncate">{words}</span><ChevronDown class="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
  </Popover.Trigger>
  <Popover.Content {side} align="start" class="max-h-[min(28rem,var(--bits-popover-content-available-height))] w-72 max-w-[calc(100vw-1.5rem)] overflow-y-auto p-1.5" aria-label={label}>
    {#each offered as engine (engine.engine)}
      <div role="group" aria-label={engineLabel(engine.engine)} class="not-first:mt-1.5 not-first:border-t not-first:pt-1.5">
        {#if many}<p class="px-2.5 py-1 text-caption text-muted-foreground" aria-hidden="true">{engineLabel(engine.engine)}{engine.available ? "" : " · unavailable"}</p>{/if}
        {#each engine.models as model (model.id)}
          {@const pressed = chosen?.engine.engine === engine.engine && chosen.model.id === model.id}
          <button type="button" class={cn(row, pressed ? "bg-accent" : "hover:bg-secondary")} aria-pressed={pressed} disabled={!engine.available}
            onclick={() => { onSelect({ engine: engine.engine, model: model.id, effort: selection?.effort && model.efforts.includes(selection.effort) ? selection.effort : model.default_effort }); if (model.efforts.length < 2) open = false; }}>
            <span class="min-w-0 flex-1 break-words">{model.label}</span>{#if pressed}<Check class="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />{/if}
          </button>
        {/each}
      </div>
    {/each}
    {#if chosen && chosen.model.efforts.length > 1}
      <div role="group" aria-label="Effort" class="mt-1.5 border-t px-2.5 pb-1 pt-2">
        <p class="pb-1 text-caption text-muted-foreground" aria-hidden="true">Effort</p>
        <div class="flex flex-wrap gap-1">
          {#each chosen.model.efforts as effort (effort)}
            <button type="button" class={cn("min-h-8 rounded-full px-3 text-body-sm outline-hidden transition-colors focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-11", selection?.effort === effort ? "bg-accent font-medium" : "text-muted-foreground hover:bg-secondary hover:text-foreground")}
              aria-pressed={selection?.effort === effort} onclick={() => { onSelect({ engine: chosen.engine.engine, model: chosen.model.id, effort }); open = false; }}>{effortLabel(effort)}</button>
          {/each}
        </div>
      </div>
    {/if}
  </Popover.Content>
</Popover.Root>
