<script lang="ts">
  /** How new versions reach the hosts. */
  import { ReadGate, SettingsGroup } from "#lib/components/page/index.ts";
  import TogglePolicy from "#lib/components/policies/TogglePolicy.svelte";
  import WrapperRolloutSection from "../WrapperRolloutSection.svelte";
  import { autoUpdateQuery } from "#lib/api/settings.ts";
  import { wrapperRolloutQuery } from "#lib/api/wrapper-rollout.ts";

  const reads = [autoUpdateQuery(), wrapperRolloutQuery()];
</script>

<ReadGate what="these settings" reads={reads}>
  <SettingsGroup title="Every host" hideTitle>
    <TogglePolicy id="auto-update" />
  </SettingsGroup>
  <WrapperRolloutSection />
</ReadGate>
