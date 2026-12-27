<script lang="ts">
  /** Messaging: whether messages between agents arrive, which one is stuck and why, who can be reached and who follows what. */
  import Plus from "@lucide/svelte/icons/plus";
  import Settings2 from "@lucide/svelte/icons/settings-2";
  import SquarePen from "@lucide/svelte/icons/square-pen";
  import { goto } from "$app/navigation";
  import { resolve } from "$app/paths";
  import { page } from "$app/state";
  import AddressesView from "#lib/components/agent-messaging/AddressesView.svelte";
  import ConversationsView from "#lib/components/agent-messaging/ConversationsView.svelte";
  import DeliveriesView from "#lib/components/agent-messaging/DeliveriesView.svelte";
  import GroupsView from "#lib/components/agent-messaging/GroupsView.svelte";
  import { MessagingFilters, VIEWS } from "#lib/components/agent-messaging/messaging-filters.svelte.ts";
  import { messagingVerdict } from "#lib/components/agent-messaging/messaging-words.ts";
  import MessagingToolbar from "#lib/components/agent-messaging/MessagingToolbar.svelte";
  import { Publications } from "#lib/components/agent-messaging/publication.svelte.ts";
  import { createServiceToggle } from "#lib/components/agent-messaging/service-toggle.svelte.ts";
  import TrafficByEngine from "#lib/components/agent-messaging/TrafficByEngine.svelte";
  import TabNav from "#lib/components/layout/TabNav.svelte";
  import { DraftGuard, Fact, Facts, IconAction, Notice, PageShell, StateBlock } from "#lib/components/page/index.ts";
  import ConsequenceList from "#lib/components/settings/ConsequenceList.svelte";
  import ModuleOptions from "#lib/components/settings/ModuleOptions.svelte";
  import { Button } from "#lib/components/ui/button/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import { authStore } from "#lib/stores/auth.ts";
  import { plural } from "#lib/verdict/verdict.ts";

  const model = new MessagingFilters();
  const publications = new Publications();
  const service = createServiceToggle();
  const confirm = $derived(service.dialog);
  const snapshot = $derived(service.state);
  const enabled = $derived(snapshot?.enabled ?? false);
  // Here agents write to each other; the operator writes on Agents.
  const canWrite = $derived($authStore.can("agent_portal.read") && $authStore.can("agent_portal.manage"));

  const waiting = $derived(snapshot?.needs_fresh_start ?? 0);
  const tabs = $derived(VIEWS.map(({ value, label }) => ({
    href: model.href(value), label, active: model.view === value,
    ...(value === "deliveries" && waiting > 0 ? { badge: waiting, badgeVariant: "attention" as const, badgeLabel: plural(waiting, "task needs you", "tasks need you") } : {}),
  })));
  let count = $state<string>();
  let failed = $state(false);
  let bare = $state(false);
  let creating = $state(false);

  // The options also open by address: other pages link to `#service-state`.
  const linked = $derived(page.url.hash === "#service-state");
  let optionsOpen = $state(false);
  function closeOptions() {
    optionsOpen = false;
    if (!linked) return;
    const url = new URL(location.href);
    url.hash = "";
    void goto(url, { replace: true, reset: false });
  }
</script>

{#snippet newGroup()}<Button variant="outline" aria-label="New group" disabled={!enabled} onclick={() => (creating = true)}><Plus class="h-4 w-4" aria-hidden="true" /><span class="max-sm:hidden">New group</span></Button>{/snippet}

<PageShell title="Messaging" verdict={snapshot && !service.error ? messagingVerdict(snapshot) : null} phoneVerdict="hidden" width="wide" inlineActions>
  {#snippet actions()}
    <IconAction label="Messaging options" onclick={() => (optionsOpen = true)}><Settings2 aria-hidden="true" /></IconAction>
    {#if canWrite}<Button variant="outline" href={resolve("agents")} class="max-sm:w-11 max-sm:px-0" aria-label="Write to an agent"><SquarePen class="h-4 w-4" aria-hidden="true" /><span class="max-sm:hidden">Write to an agent</span></Button>{/if}
  {/snippet}

  {#if service.error && !failed}<StateBlock state={snapshot ? "stale" : "error"} cause={service.error} message={`Could not check messaging: ${service.error.message}`} onRetry={() => service.retry()} retryLabel="Retry messaging state" />{/if}
  {#if snapshot && !enabled}
    <Notice title="Messaging is off" description="Agents cannot write to each other or be woken. What was sent stays readable.">
      {#snippet action()}{#if service.canManage}<Button variant="outline" size="sm" disabled={service.disabled} onclick={() => service.request(true)}>Turn on</Button>{/if}{/snippet}
    </Notice>
  {/if}

  <TabNav items={tabs} aria-label="Messaging sections" />
  {#if !bare || model.narrowed || model.active}<MessagingToolbar {model} {count} actions={model.view === "groups" && service.canManage ? newGroup : undefined} />{/if}

  {#if model.view === "conversations"}<ConversationsView filters={model} bind:count bind:failed bind:bare />
  {:else if model.view === "deliveries"}<DeliveriesView filters={model} {enabled} bind:count bind:failed bind:bare />
  {:else if model.view === "addresses"}<AddressesView filters={model} {enabled} bind:count bind:failed bind:bare />
  {:else}<GroupsView filters={model} {enabled} {publications} canCreate={service.canManage} bind:creating bind:count bind:failed bind:bare />{/if}
</PageShell>
<DraftGuard dirty={publications.unsent} preserveOnSamePath />

<ModuleOptions
  title="Messaging" label="Enable messaging" description="Agents write to each other and wake each other"
  open={optionsOpen || linked} onClose={closeOptions} id="service-state"
  enabled={snapshot?.enabled} report={service.report} needs={!service.canManage && "agent_messaging.manage"} onToggle={(next) => service.request(next)}
>
  {#snippet info()}<p>On: every active host adds the messaging instructions to its agents at their next launch.</p><p>Both directions ask first and name what they change.</p>{/snippet}
  <Facts label="Limits">
    <Fact label="Longest message" value="32 KiB" />
    <Fact label="Kept for delivery" value="1 day, up to 12 attempts" />
    <Fact label="An agent's name" value="Stays reserved for a day after it ends" />
  </Facts>
  {#if snapshot}<TrafficByEngine traffic={snapshot} />{/if}
</ModuleOptions>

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
