<script lang="ts">
  import { supervisorQuery, supervisorKey, writeSupervisor } from "#lib/api/supervisor.ts";
  import ConfirmedSwitchSetting from "./ConfirmedSwitchSetting.svelte";
</script>

<!-- The switch only. Per-agent incidents live on the topology graph (SupervisorStatus), not here. -->
<ConfirmedSwitchSetting
  id="agent-supervisor"
  label="Agent supervisor"
  description="Reminds an agent that has stalled for ten minutes, then restarts its session."
  readPermission="agent_messaging.read"
  managePermission="agent_messaging.manage"
  queryKey={supervisorKey}
  useQuery={supervisorQuery}
  write={writeSupervisor}
>
  {#snippet info()}
    <p>Restarts the same session up to five times within two hours. A running tool and an open question to you are left alone.</p>
    <p>A restart needs a persistent host with a current host agent. Off stops recovery; accepted work goes on.</p>
  {/snippet}
  {#snippet extra(view)}
    {#if view.enabled && !view.effective}<p class="text-body-sm">On, but paused while agent messaging or the API is off.</p>{/if}
  {/snippet}
</ConfirmedSwitchSetting>
