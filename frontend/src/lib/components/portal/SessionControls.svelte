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
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import { ConfirmGate, isConfirmCancelled } from "#lib/components/ui/confirm-gate.svelte.ts";

  const canReadMessaging = $derived($authStore.can("agent_messaging.read"));

  const client = useQueryClient();
  const stateQuery = createQuery(() => ({
    queryKey: ["agent-portal", "state"],
    queryFn: () => api.get<{ enabled: boolean; active_sessions: number; queued_messages: number; dead_messages: number }>("/admin/agent-portal/state"),
  }));
  let saving = $state(false);
  // Off cancels pending input and ends console relays at once, so it asks (D-2); on is one click.
  const offGate = new ConfirmGate<false>();
  const queued = $derived(stateQuery.data?.queued_messages ?? 0);
  const active = $derived(stateQuery.data?.active_sessions ?? 0);
  function offConsequence(queued: number, active: number): string {
    const input = queued > 0 ? `${queued} queued ${queued === 1 ? "input is" : "inputs are"} cancelled` : "Pending input is cancelled";
    const relays = active > 0 ? " and console relays to active sessions end" : "";
    return `${input}${relays} at once. New sessions are no longer recorded, so operators cannot talk to agents from the console or Android. Turning sessions back on is one click.`;
  }
  function toggle(enabled: boolean): void {
    if (enabled) return void setEnabled(true);
    offGate.ask(false).catch((err) => { if (!isConfirmCancelled(err)) throw err; });
  }
  async function save(enabled: boolean): Promise<void> {
    await api.post("/admin/agent-portal/state", { enabled });
    await Promise.all([
      client.invalidateQueries({ queryKey: ["agent-portal"] }),
      client.invalidateQueries({ queryKey: agentSessionKeys.all }),
    ]);
    toast.success("Agent sessions disabled; pending input cancelled");
  }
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
    <Switch id="agent-sessions-toggle" bind:checked={() => stateQuery.data?.enabled ?? false, () => {}} disabled={saving || offGate.busy || !stateQuery.data} onCheckedChange={toggle} />
  {/snippet}
  {#if stateQuery.isError}
    <StateBlock state="error" cause={stateQuery.error} message={`Could not load the agent sessions setting: ${stateQuery.error.message}`} onRetry={() => stateQuery.refetch()} retryLabel="Retry agent sessions setting" />
  {:else if stateQuery.data}
    {@const failed = stateQuery.data.dead_messages ?? 0}
    <p class="text-body-sm text-muted-foreground" data-testid="agent-sessions-counts">{stateQuery.data.active_sessions ?? 0} active · {stateQuery.data.queued_messages ?? 0} queued · {#if failed > 0 && canReadMessaging}<a class="text-primary underline-offset-2 hover:underline" href={resolve("agent-messaging?view=deliveries&message_status=dead")}>{failed} failed {failed === 1 ? "delivery" : "deliveries"}</a>{:else}{failed} failed deliveries{/if}</p>
  {/if}
</PolicyRow>

<ConfirmDialog
  bind:open={offGate.open}
  title="Turn off agent sessions?"
  description={offConsequence(queued, active)}
  confirmLabel="Turn off agent sessions"
  busyLabel="Turning off…"
  destructive
  busy={offGate.busy}
  error={offGate.error}
  onConfirm={() => offGate.confirm(() => save(false), "Could not turn off agent sessions")}
  onClose={() => offGate.cancel()}
/>
