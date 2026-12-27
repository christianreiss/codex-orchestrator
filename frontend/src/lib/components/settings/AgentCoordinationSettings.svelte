<script lang="ts">
  import { useQueryClient } from "@tanstack/svelte-query";
  import { coordinationStateKey, coordinationStateQuery, writeCoordinationState } from "#lib/api/coordination.ts";
  import ConfirmedSwitchSetting from "./ConfirmedSwitchSetting.svelte";

  const client = useQueryClient();
  function refreshDependents() {
    void client.invalidateQueries({ queryKey: ["agent-scopes"] });
    void client.invalidateQueries({ queryKey: ["topology"] });
  }
</script>

<ConfirmedSwitchSetting
  id="agent-coordination"
  label="Agent coordination"
  description="Agents share a room and claim files before changing them."
  readPermission="agent_messaging.read"
  managePermission="agent_messaging.manage"
  queryKey={coordinationStateKey}
  useQuery={coordinationStateQuery}
  write={writeCoordinationState}
  onConfirmed={refreshDependents}
>
  {#snippet info()}
    <p>Applies to every engine on every managed host. Claims are an agreement between agents; shell commands are not sandboxed.</p>
    <p>Off stops new rooms and claims. Running agents go on.</p>
  {/snippet}
</ConfirmedSwitchSetting>
