<script lang="ts">
  /**
   * The Routing tab of API keys, written for somebody who does not know the
   * terms: who answers each API, the subscriptions' settings one at a time, and
   * the switch for everything. The ids of the retired Configure panel stay, so
   * old links still land on their control.
   */
  import { Section } from "#lib/components/page/index.ts";
  import ApiStateSection from "#lib/components/settings/ApiStateSection.svelte";
  import type { ApiKeyEngine } from "#lib/api/types.ts";
  import ApiCards from "./ApiCards.svelte";
  import SubscriptionSettings from "./SubscriptionSettings.svelte";

  let { onShowKeys }: { onShowKeys?: (vendor: ApiKeyEngine) => void } = $props();
</script>

<div id="configuration" class="scroll-mt-20 space-y-10">
  <Section id="exposed-apis" title="Who answers your apps" description="An app needs an address from here and a key from the Gateway keys tab. For each address you choose who answers.">
    <ApiCards {onShowKeys} />
  </Section>

  <Section id="backend-settings" title="Subscription settings" description="Which model a subscription uses when it answers an app. The settings of your hosts are separate.">
    <SubscriptionSettings />
  </Section>

  <Section id="service-availability" title="All API traffic" description="The emergency switch for the whole server, not only for the addresses above.">
    <ApiStateSection bordered={false} />
  </Section>
</div>
