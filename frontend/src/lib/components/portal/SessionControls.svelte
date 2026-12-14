<script lang="ts">
  import { createQuery, useQueryClient } from "@tanstack/svelte-query";
  import StateBlock from "#lib/components/page/StateBlock.svelte";
  import { toast } from "svelte-sonner";
  import { api } from "#lib/api/client.ts";
  import { Switch } from "#lib/components/ui/switch/index.ts";
  import PolicyRow from "#lib/components/policies/PolicyRow.svelte";
  import { agentSessionKeys } from "#lib/api/agentSessions.ts";
  import { resolve } from "$app/paths";
  import { authStore } from "#lib/stores/auth.ts";

  const canReadMessaging = $derived($authStore.can("agent_messaging.read"));

  const client = useQueryClient();
  const stateQuery = createQuery(() => ({
    queryKey: ["agent-portal", "state"],
    queryFn: () => api.get<{ enabled: boolean; active_sessions: number; queued_messages: number; dead_messages: number }>("/admin/agent-portal/state"),
  }));
  let saving = $state(false);
  async function setEnabled(enabled: boolean) {
    saving = true;
    try {
      await api.post("/admin/agent-portal/state", { enabled });
      await Promise.all([
        client.invalidateQueries({ queryKey: ["agent-portal"] }),
        client.invalidateQueries({ queryKey: agentSessionKeys.all }),
      ]);
      toast.success(enabled ? "Agent sessions enabled" : "Agent sessions disabled; pending input cancelled");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not save session settings");
    } finally { saving = false; }
  }
</script>

<PolicyRow
  id="agent-sessions"
  controlId="agent-sessions-toggle"
  label="Agent sessions"
  help="Record sessions and let operators talk to agents from the console and Android. Turning this off cancels pending input."
>
  {#snippet control()}
    <Switch id="agent-sessions-toggle" checked={stateQuery.data?.enabled ?? false} disabled={saving || !stateQuery.data} onCheckedChange={setEnabled} />
  {/snippet}
  {#if stateQuery.isError}
    <StateBlock state="error" cause={stateQuery.error} message={`Could not load the agent sessions setting: ${stateQuery.error.message}`} onRetry={() => stateQuery.refetch()} retryLabel="Retry agent sessions setting" />
  {:else if stateQuery.data}
    {@const failed = stateQuery.data.dead_messages ?? 0}
    <p class="text-body-sm text-muted-foreground" data-testid="agent-sessions-counts">{stateQuery.data.active_sessions ?? 0} active · {stateQuery.data.queued_messages ?? 0} queued · {#if failed > 0 && canReadMessaging}<a class="text-primary underline-offset-2 hover:underline" href={resolve("agent-messaging?view=deliveries&message_status=dead")}>{failed} failed {failed === 1 ? "delivery" : "deliveries"}</a>{:else}{failed} failed deliveries{/if}</p>
  {/if}
</PolicyRow>
