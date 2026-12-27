<script lang="ts">
  import { PageShell } from "#lib/components/page/index.ts";
  import QuotasSection from "#lib/components/settings/QuotasSection.svelte";
</script>

<PageShell title="Usage limits" width="narrow">
  <div id="quota-enforcement" class="scroll-mt-20"><QuotasSection /></div>
</PageShell>
