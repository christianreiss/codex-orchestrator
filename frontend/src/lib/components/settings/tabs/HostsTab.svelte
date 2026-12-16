<script lang="ts">
  import { Section } from "#lib/components/page/index.ts";
  import TogglePolicy from "#lib/components/policies/TogglePolicy.svelte";
  import CleanupPolicy from "#lib/components/policies/CleanupPolicy.svelte";
</script>

<Section id="hosts" title="Hosts" description="How managed hosts update, identify themselves and get access. A note shows when individual hosts keep their own value.">
  <div class="divide-y border-y">
    <TogglePolicy id="auto-update" />
    <TogglePolicy id="launch-picker" />
    <TogglePolicy id="reverse-dns" />
    <TogglePolicy id="insecure-approval" />
    <TogglePolicy id="host-spawn" />
    <div id="host-lifecycle" class="scroll-mt-24"><CleanupPolicy /></div>
  </div>
</Section>
