<script lang="ts">
  /** The subscriptions that can answer apps, one folded row each. A link to a row (`#grok-proxy`) opens it. */
  import { page } from "$app/state";
  import HiddenEngineNote from "#lib/components/engines/HiddenEngineNote.svelte";
  import { apiSurfacesQuery } from "#lib/api/settings.ts";
  import { useFleetEngines } from "#lib/engines/fleet-engines.ts";
  import SubscriptionRow, { type SubscriptionEngine } from "./SubscriptionRow.svelte";
  import { answerOf, surfaceLabel, usesSubscription } from "./gateway-model";

  const ENGINES: SubscriptionEngine[] = ["claude", "grok", "kimi"];
  const fleet = useFleetEngines();
  const surfaces = apiSurfacesQuery();

  const linked = $derived(ENGINES.find((engine) => page.url.hash === `#${engine}-proxy` || page.url.hash === `#${engine}-engine`));
  // A linked row stays although its engine is off: a link never lands on nothing.
  const shown = $derived(ENGINES.filter((engine) => $fleet.isEnabled(engine) || engine === linked));
  const open = $state<Record<SubscriptionEngine, boolean>>({ claude: false, grok: false, kimi: false });
  $effect(() => { if (linked) open[linked] = true; });

  function usedBy(engine: SubscriptionEngine): string | null {
    if (!surfaces.data) return null;
    const names = surfaces.data.surfaces
      .filter((row) => !row.disabled && row.backend === engine && usesSubscription(answerOf(row.source, row.fallback)))
      .map((row) => surfaceLabel(row.surface));
    return names.length ? `Answers the ${new Intl.ListFormat("en").format(names)} API${names.length > 1 ? "s" : ""}` : "Answers no API above";
  }
</script>

<div class="divide-y border-y">
  {#each shown as engine (engine)}
    <SubscriptionRow {engine} bind:open={open[engine]} usedBy={usedBy(engine)} />
  {/each}
</div>
{#if $fleet.isEnabled("codex")}<p class="mt-2 text-body-sm text-muted-foreground">Codex has nothing to set here.</p>{/if}
<HiddenEngineNote count={ENGINES.length - shown.length} />
