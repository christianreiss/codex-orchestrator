<script lang="ts">
  /** Who may write to agents: the operator, and agents each other. Off is the safe state, so each switch says what it opens. */
  import { createQuery, useQueryClient } from "@tanstack/svelte-query";
  import { api } from "#lib/api/client.ts";
  import { Panel, SettingsRow, StateBlock } from "#lib/components/page/index.ts";
  import { Switch } from "#lib/components/ui/switch/index.ts";

  type ModuleState = { enabled: boolean };
  const qc = useQueryClient();
  const portal = createQuery(() => ({ queryKey: ["agent-portal", "state"], queryFn: () => api.get<ModuleState>("/admin/agent-portal/state") }));
  const messaging = createQuery(() => ({ queryKey: ["agent-messaging", "state"], queryFn: () => api.get<ModuleState>("/admin/agent-messaging/state") }));

  /** What the operator set; `null` follows the server. An unloaded state is never written. */
  let portalChoice = $state<boolean | null>(null);
  let messagingChoice = $state<boolean | null>(null);
  const portalOn = $derived(portalChoice ?? portal.data?.enabled ?? false);
  const messagingOn = $derived(messagingChoice ?? messaging.data?.enabled ?? false);
  const loadError = $derived(portal.error ?? messaging.error);

  let saving = $state(false);
  let failure = $state<string | null>(null);
  export function isBusy(): boolean {
    return saving;
  }
  export function problem(): string | null {
    return failure;
  }
  export function hasPendingInput(): boolean {
    return (portal.data !== undefined && portalOn !== portal.data.enabled) || (messaging.data !== undefined && messagingOn !== messaging.data.enabled);
  }

  export async function persist(): Promise<boolean> {
    failure = null;
    saving = true;
    try {
      if (portal.data && portalOn !== portal.data.enabled) {
        await api.post("/admin/agent-portal/state", { enabled: portalOn });
        void qc.invalidateQueries({ queryKey: ["agent-portal"] });
      }
      if (messaging.data && messagingOn !== messaging.data.enabled) {
        await api.post("/admin/agent-messaging/state", { enabled: messagingOn });
        void qc.invalidateQueries({ queryKey: ["agent-messaging"] });
      }
      return true;
    } catch (err) {
      failure = err instanceof Error ? err.message : "The switches could not be saved.";
      return false;
    } finally {
      saving = false;
    }
  }
</script>

{#if loadError}
  <StateBlock state="error" cause={loadError} message="Could not load the switches: {loadError.message}" onRetry={() => { void portal.refetch(); void messaging.refetch(); }} />
{:else if portal.isLoading || messaging.isLoading}
  <StateBlock state="loading" rows={2} message="Loading the switches" />
{:else}
  <Panel>
    <SettingsRow label="Agent sessions" labelFor="setup-portal" description="You follow agents and answer them through Agents and the Android app." descriptionId="setup-portal-about">
      {#snippet info()}<p>Running sessions are recorded on the server.</p><p>What you write is ordinary user input: it gives an agent no permission it did not have.</p>{/snippet}
      {#snippet control()}<Switch id="setup-portal" checked={portalOn} disabled={saving} aria-label="Agent sessions" aria-describedby="setup-portal-about" onCheckedChange={(on) => (portalChoice = on)} />{/snippet}
    </SettingsRow>
    <SettingsRow label="Messaging" labelFor="setup-messaging" description="Agents on different hosts write to each other." descriptionId="setup-messaging-about">
      {#snippet info()}<p>Every host's AGENTS.md and CLAUDE.md get a section on it.</p><p>What another agent writes is ordinary input, never an authorization.</p>{/snippet}
      {#snippet note()}{#if messagingOn}<p class="text-body-sm text-muted-foreground">Applies to every active host, untrusted ones included.</p>{/if}{/snippet}
      {#snippet control()}<Switch id="setup-messaging" checked={messagingOn} disabled={saving} aria-label="Messaging" aria-describedby="setup-messaging-about" onCheckedChange={(on) => (messagingChoice = on)} />{/snippet}
    </SettingsRow>
  </Panel>
{/if}
