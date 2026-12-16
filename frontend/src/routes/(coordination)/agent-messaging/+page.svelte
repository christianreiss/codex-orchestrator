<script lang="ts">
  import ModuleOffNotice from "#lib/components/feedback/ModuleOffNotice.svelte";
  import { useQueryClient } from "@tanstack/svelte-query";
  import { toast } from "svelte-sonner";
  import RefreshCw from "@lucide/svelte/icons/refresh-cw";
  import Settings from "@lucide/svelte/icons/settings";
  import { page } from "$app/state";
  import { PageShell, StatStrip } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import AddressesView from "#lib/components/agent-messaging/AddressesView.svelte";
  import ConversationsView from "#lib/components/agent-messaging/ConversationsView.svelte";
  import DeliveryLog from "#lib/components/agent-messaging/DeliveryLog.svelte";
  import Groups from "#lib/components/agent-messaging/Groups.svelte";
  import MessagingToolbar from "#lib/components/agent-messaging/MessagingToolbar.svelte";
  import ServiceNotes from "#lib/components/agent-messaging/ServiceNotes.svelte";
  import TrafficByEngine from "#lib/components/agent-messaging/TrafficByEngine.svelte";
  import { createMessagingFilters } from "#lib/components/agent-messaging/messaging-filters.svelte.ts";
  import { createServiceToggle } from "#lib/components/agent-messaging/service-toggle.svelte.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import ConsequenceList from "#lib/components/settings/ConsequenceList.svelte";
  import { agentMessagingKeys } from "#lib/api/agentMessaging.ts";

  const filters = createMessagingFilters();
  const service = createServiceToggle();
  const confirm = $derived(service.dialog);
  const queryClient = useQueryClient();

  let settingsOpen = $state(page.url.hash === "#service-state");
  const snapshot = $derived(service.state);
  const enabled = $derived(snapshot?.enabled ?? false);
  // Same statuses as the traffic matrix, reboot holds included. Neutral: in-flight work resolves itself.
  const inFlight = $derived(
    snapshot?.in_flight ?? (snapshot?.messages.queued ?? 0) + (snapshot?.messages.leased ?? 0) + (snapshot?.messages.accepted ?? 0) + (snapshot?.messages.reboot_hold ?? 0),
  );
  const needsFreshStart = $derived(snapshot?.needs_fresh_start ?? 0);
  const stats = $derived([
    { label: "Reachable addresses", value: snapshot?.addresses ?? 0 },
    { label: "Live", value: snapshot?.live_addresses ?? 0, tone: "success" as const },
    { label: "Relays", value: snapshot?.relays ?? 0 },
    { label: "Conversations", value: snapshot?.conversations ?? snapshot?.open_conversations ?? 0 },
    { label: "In flight", value: inFlight },
  ]);
  function showFreshStart() {
    filters.needs = "fresh_start";
    filters.view = "deliveries";
  }

  async function refresh() {
    await queryClient.invalidateQueries({ queryKey: agentMessagingKeys.all });
    toast.success("Messages refreshed");
  }
</script>

<PageShell
  title="Messaging"
  description="Conversations between agents and the server."
  toggle={{ label: "Enable messaging", checked: service.checked, disabled: service.disabled, onChange: (next) => service.request(next) }}
>
  {#snippet actions()}
    <Button variant="outline" size="sm" onclick={refresh}><RefreshCw class="h-4 w-4" /> Refresh</Button>
    <Button variant="ghost" size="icon" aria-label="Service settings" aria-expanded={settingsOpen} aria-controls="service-state" title="Service settings" onclick={() => (settingsOpen = !settingsOpen)}>
      <Settings class="h-4 w-4" />
    </Button>
  {/snippet}

  {#if needsFreshStart > 0}
    <p role="status" class="flex flex-wrap items-center gap-3 rounded-md border border-warning/25 bg-warning-muted px-3 py-2 text-body-sm text-warning-muted-foreground">
      <span class="min-w-0">{needsFreshStart === 1 ? "1 work item waits" : `${needsFreshStart} work items wait`} for a fresh-start approval. Approve a fresh start or discard {needsFreshStart === 1 ? "it" : "them"}.</span>
      <Button size="sm" variant="outline" onclick={showFreshStart}>Review {needsFreshStart === 1 ? "it" : "them"}</Button>
    </p>
  {/if}

  {#if snapshot && !enabled}
    <ModuleOffNotice>
      Messages are off. Discovery, send, reply, wake, resume and relay polling are blocked; retained metadata and audit history stay readable.
    </ModuleOffNotice>
  {/if}

  {#if settingsOpen}<ServiceNotes {enabled} />{/if}

  {#if snapshot && enabled}<StatStrip items={stats} />{:else if !snapshot}<p role="status" class="text-body-sm text-muted-foreground">Message counts unavailable until the service status loads.</p>{/if}

  <MessagingToolbar model={filters} />

  {#if filters.view === "conversations"}
    <ConversationsView {filters} />
  {:else if filters.view === "addresses"}
    <AddressesView {enabled} />
  {:else if filters.view === "groups"}
    <Groups {enabled} />
  {:else}
    <DeliveryLog {filters} {enabled} />
  {/if}

  <TrafficByEngine traffic={snapshot} />
</PageShell>

<ConfirmDialog
  open={confirm.open}
  size="md"
  title={confirm.copy.title}
  description={confirm.copy.description}
  confirmLabel={confirm.copy.confirmLabel}
  busyLabel="Applying…"
  destructive={confirm.copy.destructive}
  busy={confirm.busy}
  onConfirm={confirm.onConfirm}
  onClose={confirm.onClose}
>
  <ConsequenceList items={confirm.copy.consequences} />
</ConfirmDialog>
