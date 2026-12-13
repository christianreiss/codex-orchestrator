<script lang="ts">
  /**
   * The Routing tab of API keys: who answers each API and its default engine,
   * the subscription engines' gateway defaults and the global kill switch.
   * Flat sections (VIS-5); the ids of the retired Configure panel stay, so old
   * links still land on their control.
   */
  import { Section } from "#lib/components/page/index.ts";
  import ExposedApisTable from "./ExposedApisTable.svelte";
  import ApiStateSection from "#lib/components/settings/ApiStateSection.svelte";
  import KimiEngineSection from "#lib/components/settings/KimiEngineSection.svelte";
  import GrokEngineSection from "#lib/components/settings/GrokEngineSection.svelte";
  import ClaudeEngineSection from "#lib/components/settings/ClaudeEngineSection.svelte";
  import type { ApiKeyEngine } from "#lib/api/types.ts";

  let { onShowKeys }: { onShowKeys?: (vendor: ApiKeyEngine) => void } = $props();
</script>

<div id="configuration" class="scroll-mt-20 space-y-8">
  <Section id="exposed-apis" title="Exposed APIs" description="Turn an API on or off, choose who answers it and the engine that answers it by subscription.">
    <ExposedApisTable {onShowKeys} />
  </Section>

  <Section id="backend-settings" title="Subscription defaults" description="Model and limits each subscription engine uses when it answers an API, also after a fallback.">
    <div id="claude-proxy" class="scroll-mt-20"><ClaudeEngineSection headingLevel={3} /></div>
    <div id="grok-proxy" class="scroll-mt-20"><GrokEngineSection headingLevel={3} /></div>
    <div id="kimi-proxy" class="scroll-mt-20"><KimiEngineSection headingLevel={3} /></div>
  </Section>

  <Section id="service-availability" title="All API traffic">
    <ApiStateSection bordered={false} />
  </Section>
</div>
