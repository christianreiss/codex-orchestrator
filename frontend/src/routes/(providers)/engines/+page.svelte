<script lang="ts">
  import { SvelteSet } from "svelte/reactivity";
  import { goto } from "$app/navigation";
  import { resolve } from "$app/paths";
  import { page } from "$app/state";
  import { sharedDenial } from "#lib/api/access-denied.ts";
  import { engineStateQuery } from "#lib/api/settings.ts";
  import { movedAnchorTarget, tabEngineForHash } from "#lib/components/engines/engine-anchors.ts";
  import EngineMark from "#lib/components/engines/EngineMark.svelte";
  import EngineSection from "#lib/components/engines/EngineSection.svelte";
  import { Notice, PageShell, ReadOnly, StateBlock } from "#lib/components/page/index.ts";
  import * as Tabs from "#lib/components/ui/tabs/index.ts";
  import { ENGINES, ENGINE_META, isEngine, type Engine } from "#lib/constants/engines.ts";
  import { useFleetEngines } from "#lib/engines/fleet-engines.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { followHash } from "#lib/utils/follow-hash.svelte.ts";

  const fleet = useFleetEngines();
  const switches = engineStateQuery();
  const refusal = $derived(sharedDenial([switches]));

  // One engine at a time. The tab lives in the URL so a reload or a shared link lands on the same one;
  // without it, the first engine that is switched on.
  const requested = $derived(page.url.searchParams.get("engine") ?? "");
  const current = $derived<Engine>(isEngine(requested) ? requested : ($fleet.enabled[0] ?? ENGINES[0]));
  // A tab loads with its first visit and keeps its drafts afterwards.
  const visited = new SvelteSet<Engine>();
  $effect.pre(() => { visited.add(current); });

  function selectEngine(engine: string) {
    if (isEngine(engine)) void goto(`?engine=${engine}`, { replace: true, reset: false });
  }

  followHash(async (hash) => {
    // Sections that moved to /limits and /settings keep their old bookmarks working.
    const moved = movedAnchorTarget(hash);
    if (moved) { void goto(resolve(moved.slice(1)), { replace: true }); return false; }
    const engine = tabEngineForHash(hash);
    if (engine && engine !== current) await goto(`?engine=${engine}${hash}`, { replace: true, reset: false });
  });
</script>

<PageShell title="Engines" width="narrow">
  {#if refusal}
    <StateBlock state="denied" capability={refusal.capability} />
  {:else}
    {#if !$authStore.can("settings.manage")}<ReadOnly needs="settings.manage" />{/if}
    {#if $fleet.known && $fleet.enabled.length === 0}
      <Notice tone="warning" title="Every engine is off" description="No host can start an agent until you turn one on." />
    {/if}

    <Tabs.Root value={current} onValueChange={selectEngine}>
      <div id="engine-state" class="scroll-mt-20">
        <Tabs.List aria-label="Engines">
          {#each ENGINES as engine (engine)}
            <Tabs.Trigger value={engine}>
              <EngineMark {engine} />
              {ENGINE_META[engine].label}
              {#if $fleet.known && !$fleet.isEnabled(engine)}<span class="font-normal text-muted-foreground" data-testid="engine-off-{engine}">Off</span>{/if}
            </Tabs.Trigger>
          {/each}
        </Tabs.List>
      </div>

      {#each ENGINES as engine (engine)}
        <Tabs.Content value={engine} class="mt-6">
          <div id={engine === current ? "defaults" : undefined} class="scroll-mt-20">
            {#if visited.has(engine)}<EngineSection {engine} />{/if}
          </div>
        </Tabs.Content>
      {/each}
    </Tabs.Root>
  {/if}
</PageShell>
