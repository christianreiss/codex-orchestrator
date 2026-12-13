<script lang="ts">
  import { goto } from "$app/navigation";
  import { page } from "$app/state";
  import { resolve } from "$app/paths";
  import { PageShell } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { Badge } from "#lib/components/ui/badge/index.ts";
  import * as Tabs from "#lib/components/ui/tabs/index.ts";
  import ArrowUpRight from "@lucide/svelte/icons/arrow-up-right";
  import EngineMasterSwitches from "#lib/components/settings/EngineMasterSwitches.svelte";
  import EngineSection from "#lib/components/engines/EngineSection.svelte";
  import EngineDangerZone from "#lib/components/engines/EngineDangerZone.svelte";
  import { advancedEngineForHash, movedAnchorTarget, tabEngineForHash } from "#lib/components/engines/engine-anchors.ts";
  import { ENGINES, ENGINE_META, isEngine, type Engine } from "#lib/constants/engines.ts";
  import { useFleetEngines } from "#lib/engines/fleet-engines.ts";
  import { followHash } from "#lib/utils/follow-hash.svelte.ts";

  const fleet = useFleetEngines();

  // One engine at a time. The tab lives in the URL so a reload or a shared link
  // lands on the same one; without it, the first engine that is switched on.
  const requested = $derived(page.url.searchParams.get("engine") ?? "");
  const current = $derived<Engine>(isEngine(requested) ? requested : ($fleet.enabled[0] ?? ENGINES[0]));

  // Which engine's Advanced disclosure is open. Closed content is not rendered,
  // so a hash that points inside one (`#claude-client`) must open it before
  // the browser can scroll there.
  let advanced = $state<Record<Engine, boolean>>({ codex: false, claude: false, grok: false, kimi: false });

  function selectEngine(engine: string) {
    if (!isEngine(engine)) return;
    void goto(`?engine=${engine}`, { replace: true, reset: false });
  }

  followHash(async (hash) => {
    // Sections that moved to /limits and /settings keep their old bookmarks working.
    const moved = movedAnchorTarget(hash);
    if (moved) { void goto(resolve(moved.slice(1)), { replace: true }); return false; }

    const engine = tabEngineForHash(hash);
    if (engine && engine !== current) await goto(`?engine=${engine}${hash}`, { replace: true, reset: false });
    const advancedEngine = advancedEngineForHash(hash);
    if (advancedEngine) advanced[advancedEngine] = true;
  });
</script>

<PageShell title="Engines" description="Turn engines on or off and set what new sessions of each use. Per-host exceptions override these defaults; quotas are under Usage limits.">
  {#snippet actions()}
    <Button variant="outline" href={resolve("hosts")} title="Host overrides">Per-host exceptions <ArrowUpRight class="h-4 w-4" /></Button>
  {/snippet}

  <div id="engine-state" class="scroll-mt-20"><EngineMasterSwitches /></div>

  <Tabs.Root value={current} onValueChange={selectEngine} class="flex flex-col gap-4">
    <!-- At 320 px the engine tabs scroll inside this strip, never the page. -->
    <div class="-m-1 max-w-full overflow-x-auto p-1">
      <Tabs.List class="w-max justify-start" aria-label="Engine defaults">
        {#each ENGINES as engine (engine)}
          <Tabs.Trigger value={engine} class="shrink-0 gap-2">
            <span class="h-2 w-2 shrink-0 rounded-full {ENGINE_META[engine].color}" aria-hidden="true"></span>
            {ENGINE_META[engine].label}
            {#if $fleet.known && !$fleet.isEnabled(engine)}<Badge variant="warning">Off</Badge>{/if}
          </Tabs.Trigger>
        {/each}
      </Tabs.List>
    </div>

    {#each ENGINES as engine (engine)}
      <Tabs.Content value={engine} class="space-y-8">
        <div id={engine === current ? "defaults" : undefined} class="scroll-mt-20">
          <EngineSection {engine} bind:advancedOpen={advanced[engine]} />
        </div>
        <EngineDangerZone {engine} />
      </Tabs.Content>
    {/each}
  </Tabs.Root>
</PageShell>
