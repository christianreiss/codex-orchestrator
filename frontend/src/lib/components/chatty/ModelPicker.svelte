<script lang="ts">
  /**
   * Who answers: one compact chip in the composer footer instead of engine
   * and model pills in the header. Automatic shows the configured order; each
   * engine shows whether it can answer now and why not. Locked while a request
   * is active, as the server requires.
   */
  import { reasonText } from "./presentation";
  import * as Popover from "#lib/components/ui/popover/index.ts";
  import { engineLabel, isEngine } from "#lib/constants/engines.ts";
  import EngineAvatar from "#lib/components/portal/EngineAvatar.svelte";
  import type { ChattyStatus, Engine, Selection } from "#lib/api/chatty.ts";
  import Check from "@lucide/svelte/icons/check";
  import ChevronDown from "@lucide/svelte/icons/chevron-down";
  import Route from "@lucide/svelte/icons/route";

  type Props = { engines: ChattyStatus["engines"]; selection: Selection | undefined; locked: boolean; onSelect: (engine: Engine | null, model: string | null) => void };
  let { engines, selection, locked, onSelect }: Props = $props();
  let open = $state(false);
  const chosen = $derived(engines.find((e) => e.engine === selection?.engine));
  const modelName = $derived(chosen?.models.find((m) => m.id === selection?.model)?.display_name);
  const label = $derived(selection?.engine ? `${engineLabel(selection.engine)}${modelName ? ` · ${modelName}` : ""}` : "Automatic");
  const order = $derived(engines.map((e) => engineLabel(e.engine)).join(" → "));
  function pick(engine: Engine | null, model: string | null = null, close = true) {
    onSelect(engine, model);
    if (close) open = false;
  }
</script>

<Popover.Root bind:open>
  <Popover.Trigger disabled={locked} aria-label={`Who answers: ${label}${locked ? " (locked while Chatty works)" : ""}`}
    title={locked ? "Locked while Chatty works" : "Choose who answers"}
    class="chatty-element inline-flex min-h-8 min-w-0 max-w-[14rem] items-center gap-1.5 rounded px-2 text-body-sm text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-60">
    {#if selection?.engine && isEngine(selection.engine)}<EngineAvatar engine={selection.engine} size="xs" />{:else}<Route size={16} class="shrink-0" aria-hidden="true" />{/if}
    <!-- Locked while Chatty works: only the glyph, never a clipped stub of the label (the name stays in aria-label). -->
    {#if !locked}<span class="min-w-0 truncate">{label}</span>
    <ChevronDown size={16} class="shrink-0" aria-hidden="true" />{/if}
  </Popover.Trigger>
  <Popover.Content side="top" align="start" class="w-80 max-w-[calc(100vw-2rem)] p-2">
    <div role="group" aria-label="Chatty engine">
      <p class="px-2 pb-1 pt-1 text-caption font-medium text-muted-foreground">Who answers</p>
      <button type="button" class="picker-row" aria-pressed={!selection?.engine} onclick={() => pick(null)}>
        <span class="picker-check">{#if !selection?.engine}<Check size={16} aria-hidden="true" />{/if}</span>
        <span class="min-w-0 flex-1"><span class="block font-medium">Automatic</span><span class="block text-caption text-muted-foreground">{order}; the next one answers if one fails</span></span>
      </button>
      {#each engines as engine (engine.engine)}
        <button type="button" class="picker-row" aria-pressed={selection?.engine === engine.engine}
          aria-label={`${engineLabel(engine.engine)}${engine.ready ? "" : ` · unavailable${engine.reason ? `: ${reasonText(engine.reason)}` : ""}`}`}
          onclick={() => pick(engine.engine, null, false)}>
          <span class="picker-check">{#if selection?.engine === engine.engine}<Check size={16} aria-hidden="true" />{/if}</span>
          <span class="min-w-0 flex-1">
            <span class="flex items-center gap-2 font-medium">{engineLabel(engine.engine)}{#if !engine.ready}<span class="h-2 w-2 rounded-full bg-warning" aria-hidden="true"></span>{/if}</span>
            {#if !engine.ready}<span class="block break-words text-caption text-muted-foreground">Unavailable{engine.reason ? `: ${reasonText(engine.reason)}` : ""}</span>{/if}
          </span>
        </button>
      {/each}
    </div>
    {#if chosen}
      <div role="group" aria-label="Chatty model" class="mt-2 max-h-56 overflow-y-auto border-t pt-2">
        <p class="px-2 pb-1 text-caption font-medium text-muted-foreground">{engineLabel(chosen.engine)} model</p>
        <button type="button" class="picker-row" aria-pressed={!selection?.model} onclick={() => pick(chosen.engine, null)}>
          <span class="picker-check">{#if !selection?.model}<Check size={16} aria-hidden="true" />{/if}</span><span class="min-w-0 flex-1">Default model</span>
        </button>
        {#each chosen.models as model (model.id)}
          <button type="button" class="picker-row" aria-pressed={selection?.model === model.id} onclick={() => pick(chosen.engine, model.id)}>
            <span class="picker-check">{#if selection?.model === model.id}<Check size={16} aria-hidden="true" />{/if}</span><span class="min-w-0 flex-1 break-words">{model.display_name}</span>
          </button>
        {/each}
      </div>
    {/if}
  </Popover.Content>
</Popover.Root>

<style>
  .picker-row { display: flex; width: 100%; min-height: 2.25rem; align-items: flex-start; gap: .5rem; border-radius: var(--radius-sm); padding: .5rem; text-align: left; font-size: .875rem; line-height: 1.25rem; transition: background-color var(--dur, .12s); }
  .picker-row:hover { background: hsl(var(--accent)); color: hsl(var(--accent-foreground)); }
  .picker-row:focus-visible { outline: 2px solid hsl(var(--ring)); outline-offset: -2px; }
  .picker-row[aria-pressed="true"] { background: hsl(var(--primary) / .08); }
  .picker-check { display: inline-flex; width: 1rem; height: 1.25rem; flex-shrink: 0; align-items: center; color: hsl(var(--primary)); }
  @media (any-pointer: coarse) { .picker-row { min-height: 44px; } }
</style>
