<script lang="ts">
  import { callsKey, callsMissing, callsQuery, writeCalls } from "#lib/api/calls.ts";
  import ConfirmedSwitchSetting from "./ConfirmedSwitchSetting.svelte";
</script>

<ConfirmedSwitchSetting
  id="calls"
  label="Calls from agents"
  description="An agent that urgently needs you can ring the Android app and talk."
  readPermission="settings.read"
  managePermission="settings.manage"
  queryKey={callsKey}
  useQuery={callsQuery}
  write={writeCalls}
>
  {#snippet extra(state)}
    {@const missing = callsMissing(state)}
    {#if missing}<p class="text-body-sm text-muted-foreground">{missing}</p>{/if}
  {/snippet}
  {#snippet info()}
    <p>Agents may call only when waiting does damage, at most once in ten minutes each. If you do not answer, the question waits for you in the agent's chat.</p>
    <p>Your phone's “do not disturb” applies. What was said is kept as text, the sound is not. Off ends a running call.</p>
  {/snippet}
</ConfirmedSwitchSetting>
