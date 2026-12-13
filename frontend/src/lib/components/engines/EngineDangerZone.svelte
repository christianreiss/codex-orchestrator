<script lang="ts">
  /** Last block of an engine tab: remove that engine from every host. Appears only while the engine is switched off. */
  import { Section } from "#lib/components/page/index.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { useFleetEngines } from "#lib/engines/fleet-engines.ts";
  import type { Engine } from "#lib/constants/engines.ts";
  import EngineDestroyPanel from "#lib/components/settings/EngineDestroyPanel.svelte";

  let { engine }: { engine: Engine } = $props();

  const fleet = useFleetEngines();
  const canMutate = $derived($authStore.can("settings.manage"));
</script>

{#if $fleet.known && $fleet.disabled.includes(engine)}
  <Section id="{engine}-danger" danger title="Danger zone" description="Irreversible. Available only while this engine is switched off above.">
    <EngineDestroyPanel {engine} suspended={true} {canMutate} />
  </Section>
{/if}
