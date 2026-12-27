<script lang="ts">
  /** Who answers: a chip in the composer with the engines, whether each can answer now, and the chosen one's models. */
  import * as Popover from "#lib/components/ui/popover/index.ts";
  import EngineMark from "#lib/components/engines/EngineMark.svelte";
  import { engineLabel, isEngine } from "#lib/constants/engines.ts";
  import { cn } from "#lib/utils/cn.ts";
  import type { ChattyStatus, Engine, Selection } from "#lib/api/chatty.ts";
  import { reasonText } from "./presentation";
  import Check from "@lucide/svelte/icons/check";
  import ChevronDown from "@lucide/svelte/icons/chevron-down";

  /** `locked` while a request is active, as the server requires. */
  type Props = { engines: ChattyStatus["engines"]; selection: Selection | undefined; locked: boolean; onSelect: (engine: Engine | null, model: string | null) => void };
  let { engines, selection, locked, onSelect }: Props = $props();
  let open = $state(false);
  const engine = $derived(selection?.engine ?? null);
  const chosen = $derived(engines.find((e) => e.engine === engine));
  const modelName = $derived(chosen?.models.find((m) => m.id === selection?.model)?.display_name);
  const label = $derived(engine ? `${engineLabel(engine)}${modelName ? ` · ${modelName}` : ""}` : "Automatic");
  function pick(next: Engine | null, model: string | null = null, close = true) {
    onSelect(next, model);
    if (close) open = false;
  }
</script>

<Popover.Root bind:open>
  <Popover.Trigger disabled={locked} aria-label={`Who answers: ${label}${locked ? " (locked while Chatty works)" : ""}`} title={locked ? "Locked while Chatty works" : "Choose who answers"}
    class="inline-flex min-h-8 min-w-0 max-w-[14rem] items-center gap-1.5 rounded-full px-2.5 text-body-sm font-medium text-muted-foreground outline-hidden transition-colors duration-operator hover:bg-secondary hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:hover:bg-transparent">
    {#if engine && isEngine(engine)}<EngineMark {engine} class="h-4 w-4" />{/if}<span class="min-w-0 truncate">{label}</span>{#if !locked}<ChevronDown class="h-3.5 w-3.5 shrink-0" aria-hidden="true" />{/if}
  </Popover.Trigger>
  <Popover.Content side="top" align="start" class="w-80 max-w-[calc(100vw-1.5rem)] p-1.5" aria-label="Who answers">
    <div role="group" aria-label="Chatty engine">
      {@render row({ label: "Automatic", detail: engines.map((e) => engineLabel(e.engine)).join(", then "), pressed: !engine, onclick: () => pick(null) })}
      {#each engines as e (e.engine)}
        {@const why = e.reason ? `: ${reasonText(e.reason)}` : ""}
        {@render row({ engine: e.engine, label: engineLabel(e.engine), detail: e.ready ? null : `Unavailable${why}`, name: `${engineLabel(e.engine)}${e.ready ? "" : ` · unavailable${why}`}`, pressed: engine === e.engine, onclick: () => pick(e.engine, null, false) })}
      {/each}
    </div>
    {#if chosen}
      <div role="group" aria-label="Chatty model" class="mt-1.5 border-t pt-1.5">
        {@render row({ label: "Default model", pressed: !selection?.model, onclick: () => pick(chosen.engine, null) })}
        {#each chosen.models as model (model.id)}{@render row({ label: model.display_name, pressed: selection?.model === model.id, onclick: () => pick(chosen.engine, model.id) })}{/each}
      </div>
    {/if}
  </Popover.Content>
</Popover.Root>

{#snippet row({ engine: mark, label, detail, name, pressed, onclick }: { engine?: Engine; label: string; detail?: string | null; name?: string; pressed: boolean; onclick: () => void })}
  <button type="button" aria-pressed={pressed} aria-label={name} {onclick}
    class={cn("flex min-h-9 w-full items-start gap-2.5 rounded-md px-2.5 py-2 text-left text-body outline-hidden transition-colors duration-operator focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring", pressed ? "bg-accent" : "hover:bg-secondary")}>
    {#if mark && isEngine(mark)}<EngineMark engine={mark} class={cn("mt-0.5 h-4 w-4", detail && "text-muted-foreground")} />{/if}
    <span class="min-w-0 flex-1 break-words"><span class={cn("block", mark && detail && "text-muted-foreground")}>{label}</span>{#if detail}<span class="block text-body-sm text-muted-foreground">{detail}</span>{/if}</span>
    {#if pressed}<Check class="mt-0.5 h-4 w-4 shrink-0 text-primary" aria-hidden="true" />{/if}
  </button>
{/snippet}
