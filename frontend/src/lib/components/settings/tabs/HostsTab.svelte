<script lang="ts">
  import { ReadGate, SettingsGroup } from "#lib/components/page/index.ts";
  import TogglePolicy from "#lib/components/policies/TogglePolicy.svelte";
  import CleanupPolicy from "#lib/components/policies/CleanupPolicy.svelte";
  import { hostSpawnQuery, reverseDnsQuery } from "#lib/api/settings.ts";

  const reads = [reverseDnsQuery(), hostSpawnQuery()];
</script>

<ReadGate what="these settings" reads={reads}>
  <SettingsGroup id="hosts" title="Hosts joining and leaving" hideTitle>
    <TogglePolicy id="reverse-dns" />
    <TogglePolicy id="host-spawn" />
    <div id="host-lifecycle" class="scroll-mt-20"><CleanupPolicy /></div>
  </SettingsGroup>
</ReadGate>
