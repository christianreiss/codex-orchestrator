<script lang="ts">
  import { createMutation, createQuery, useQueryClient } from "@tanstack/svelte-query";
  import { toast } from "svelte-sonner";
  import { api } from "#lib/api/client.ts";
  import { Switch } from "#lib/components/ui/switch/index.ts";
  import { rowReport, SettingsRow } from "#lib/components/page/index.ts";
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
  const save = createMutation(() => ({
    mutationFn: (enabled: boolean) => api.post("/admin/agent-portal/state", { enabled }),
    onSuccess: (_answer, enabled) => toast.success(enabled ? "Agent sessions enabled" : "Agent sessions disabled; pending input cancelled"),
    onSettled: () => Promise.all([
      client.invalidateQueries({ queryKey: ["agent-portal"] }),
      client.invalidateQueries({ queryKey: agentSessionKeys.all }),
    ]),
  }));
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
    if (enabled) return save.mutate(true);
    offGate.ask(false).catch((err) => { if (!isConfirmCancelled(err)) throw err; });
  }
</script>

{#snippet sessionsSwitch()}
  <Switch id="agent-sessions-toggle" aria-describedby="agent-sessions-help" bind:checked={() => stateQuery.data?.enabled ?? false, () => {}} disabled={save.isPending || offGate.busy} onCheckedChange={toggle} />
{/snippet}
<!-- No switch before the server has said how it stands: a disabled one would read as "off". -->
<SettingsRow
  id="agent-sessions" label="Agent sessions" labelFor={stateQuery.data ? "agent-sessions-toggle" : undefined} descriptionId="agent-sessions-help"
  description="Follow and answer agents here and on Android."
  control={stateQuery.data ? sessionsSwitch : undefined} value={stateQuery.isPending ? "Loading…" : "Not available"}
  {...rowReport(save, stateQuery, offGate.open)}
>
  {#snippet info()}<p>Sessions are recorded for this. Off cancels input that still waits and ends console connections to running agents.</p>{/snippet}
  {#snippet note()}
    {@const failed = stateQuery.data?.dead_messages ?? 0}
    {#if active + queued + failed > 0}
      <p class="text-body-sm text-muted-foreground" data-testid="agent-sessions-counts">{active} active{#if queued > 0}{" · "}{queued} queued{/if}{#if failed > 0}{" · "}{#if canReadMessaging}<a class="link" href={resolve("agent-messaging?view=deliveries&message_status=dead")}>{failed} failed {failed === 1 ? "delivery" : "deliveries"}</a>{:else}{failed} failed deliveries{/if}{/if}</p>
    {/if}
  {/snippet}
</SettingsRow>

<ConfirmDialog
  bind:open={offGate.open}
  title="Turn off agent sessions?"
  description={offConsequence(queued, active)}
  confirmLabel="Turn off agent sessions"
  busyLabel="Turning off…"
  destructive
  busy={offGate.busy}
  error={offGate.error}
  onConfirm={() => offGate.confirm(() => save.mutateAsync(false), "Could not turn off agent sessions")}
  onClose={() => offGate.cancel()}
/>
