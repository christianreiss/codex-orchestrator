<script lang="ts" module>
  import {
    claudeSettingsMutation, claudeSettingsQuery, grokModelToggleMutation, grokModelsQuery, grokSettingsMutation, grokSettingsQuery,
    kimiModelToggleMutation, kimiModelsQuery, kimiSettingsMutation, kimiSettingsQuery,
  } from "#lib/api/settings.ts";
  import { CLAUDE_MODEL_OPTIONS, GROK_MODEL_OPTIONS, KIMI_MODEL_OPTIONS } from "#lib/constants/models.ts";

  /** The engines with settings for answering apps; Codex has none. */
  export const ANSWERING = {
    claude: { settings: claudeSettingsQuery, save: claudeSettingsMutation, options: CLAUDE_MODEL_OPTIONS, field: "claude-model", models: null, toggle: null },
    grok: { settings: grokSettingsQuery, save: grokSettingsMutation, options: GROK_MODEL_OPTIONS, field: "grok-proxy-model", models: grokModelsQuery, toggle: grokModelToggleMutation },
    kimi: { settings: kimiSettingsQuery, save: kimiSettingsMutation, options: KIMI_MODEL_OPTIONS, field: "kimi-proxy-model", models: kimiModelsQuery, toggle: kimiModelToggleMutation },
  } as const;
  export type AnsweringEngine = keyof typeof ANSWERING;
</script>

<script lang="ts">
  /** The model a subscription answers with when the app names none, one row per engine. A link to a row (`#grok-proxy`) opens it. */
  import { page } from "$app/state";
  import HiddenEngineNote from "#lib/components/engines/HiddenEngineNote.svelte";
  import { SettingsGroup } from "#lib/components/page/index.ts";
  import { apiSurfacesQuery } from "#lib/api/settings.ts";
  import { useFleetEngines } from "#lib/engines/fleet-engines.ts";
  import StandardModelRow from "./StandardModelRow.svelte";
  import { answerOf, surfaceLabel, usesSubscription } from "./gateway-model";

  const ENGINES = Object.keys(ANSWERING) as AnsweringEngine[];
  const fleet = useFleetEngines();
  const surfaces = apiSurfacesQuery();

  const linked = $derived(ENGINES.find((engine) => page.url.hash === `#${engine}-proxy` || page.url.hash === `#${engine}-engine`));
  // A linked row stays although its engine is off: a link never lands on nothing.
  const shown = $derived(ENGINES.filter((engine) => $fleet.isEnabled(engine) || engine === linked));
  /** One row is open at a time; a closed one saved everything already. */
  let open = $state<AnsweringEngine | null>(null);
  $effect(() => { if (linked) open = linked; });

  function usedBy(engine: AnsweringEngine): string | undefined {
    if (!surfaces.data) return undefined;
    const names = surfaces.data.surfaces
      .filter((row) => !row.disabled && row.backend === engine && usesSubscription(answerOf(row.source, row.fallback)))
      .map((row) => surfaceLabel(row.surface));
    return names.length ? `Answers the ${new Intl.ListFormat("en").format(names)} API${names.length > 1 ? "s" : ""}` : "Answers no API above";
  }
</script>

<div class="space-y-2">
  <SettingsGroup id="backend-settings" title="Standard model" description="Answers when an app names no model, or one the subscription does not have.">
    {#each shown as engine (engine)}
      <StandardModelRow {engine} bind:open={() => open === engine, (next) => (open = next ? engine : null)} usedBy={usedBy(engine)} />
    {/each}
  </SettingsGroup>
  <HiddenEngineNote count={ENGINES.length - shown.length} />
</div>
