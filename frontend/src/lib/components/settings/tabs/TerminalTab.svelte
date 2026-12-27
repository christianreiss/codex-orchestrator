<script lang="ts">
  /** What somebody meets who starts an agent in a terminal. */
  import { ReadGate, SettingsGroup } from "#lib/components/page/index.ts";
  import TogglePolicy from "#lib/components/policies/TogglePolicy.svelte";
  import RtkSettings from "../RtkSettings.svelte";
  import SpeechInputSettings from "../SpeechInputSettings.svelte";
  import { hostOverridesQuery, launchPickerQuery } from "#lib/api/settings.ts";

  const reads = [launchPickerQuery(), hostOverridesQuery()];
</script>

<ReadGate what="these settings" reads={reads}>
  <SettingsGroup id="terminal" title="At the start" hideTitle>
    <TogglePolicy id="launch-picker" />
  </SettingsGroup>
  <RtkSettings />
  <SpeechInputSettings />
</ReadGate>
