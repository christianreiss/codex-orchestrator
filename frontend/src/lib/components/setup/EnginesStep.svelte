<script lang="ts">
  /** Which engines the fleet runs. Any number, also none for now: every host can still choose its own. */
  import Check from "@lucide/svelte/icons/check";
  import EngineMark from "#lib/components/engines/EngineMark.svelte";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { engineLabel, type Engine } from "#lib/constants/engines.ts";
  import { useFleetEngines } from "#lib/engines/fleet-engines.ts";
  import { cn } from "#lib/utils/cn.ts";
  let { engines = $bindable() }: { engines: Engine[] } = $props();
  // An engine switched off fleet-wide is not part of the fleet: it is not offered (the server refuses it anyway),
  // and one that was switched off after it was chosen drops out of the answer.
  const fleet = useFleetEngines();
  $effect(() => {
    const kept = engines.filter((engine) => $fleet.isEnabled(engine));
    if (kept.length !== engines.length) engines = kept;
  });
  function toggle(engine: Engine) {
    if (!$fleet.isEnabled(engine)) return;
    engines = engines.includes(engine) ? engines.filter((item) => item !== engine) : [...engines, engine];
  }
  /** What the next step asks for. */
  const NEEDS: Record<Engine, string> = {
    codex: "ChatGPT plan or API key",
    claude: "Claude plan or API key",
    grok: "Grok subscription",
    kimi: "Kimi Code subscription",
  };
</script>

<div class="@container space-y-3">
  <div role="group" aria-label="Engines" class="grid gap-3 sm:grid-cols-2">
    {#each $fleet.enabled as engine (engine)}
      {@const on = engines.includes(engine)}
      <button type="button" role="checkbox" aria-checked={on} aria-labelledby="setup-engine-{engine}" aria-describedby="setup-engine-{engine}-needs" onclick={() => toggle(engine)}
        class={cn(
          "flex flex-wrap items-center gap-4 rounded-xl border px-4 py-4 text-left outline-hidden transition-[border-color,background-color,color,transform] duration-operator focus-visible:ring-2 focus-visible:ring-ring active:scale-[0.99]",
          on ? "border-primary bg-accent/60" : "text-muted-foreground hover:bg-muted hover:text-foreground",
        )}>
        <EngineMark {engine} class="h-7 w-7" />
        <span class="min-w-0 flex-1 @max-[12rem]:order-last @max-[12rem]:basis-full">
          <span id="setup-engine-{engine}" class="block text-body-lg font-semibold">{engineLabel(engine)}</span>
          <span id="setup-engine-{engine}-needs" class="block text-body-sm text-muted-foreground">{NEEDS[engine]}</span>
        </span>
        <Check class={cn("ml-auto h-5 w-5 shrink-0 text-primary transition-[opacity,transform] duration-operator", on ? "opacity-100" : "scale-75 opacity-0")} aria-hidden="true" />
      </button>
    {/each}
  </div>
  <div class="-ml-2.5 flex gap-1">
    <Button variant="ghost" size="sm" disabled={$fleet.enabled.length === 0} onclick={() => (engines = [...$fleet.enabled])}>All engines</Button>
    <Button variant="ghost" size="sm" onclick={() => (engines = [])}>None yet</Button>
  </div>
</div>
