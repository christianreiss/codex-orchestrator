<script lang="ts">
  import Timestamp from "#lib/components/page/Timestamp.svelte";
  import StateBlock from "#lib/components/page/StateBlock.svelte";
  import { engineLabel } from "#lib/constants/engines.ts";
  import { createQuery } from "@tanstack/svelte-query";
  import { page } from "$app/state";
  import { goto } from "$app/navigation";
  import { resolve } from "$app/paths";
      import { toast } from "svelte-sonner";
  import { Badge } from "#lib/components/ui/badge/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { CopyButton } from "#lib/components/ui/copy-button/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import {
    agentGroupCreateMutation, agentGroupOptions, agentGroupsOptions,
    agentPublishMutation, agentSubscriptionsOptions, SERVER_TOPIC, MAX_PUBLICATION_CONTENT_BYTES,
    type AgentPublication, type AgentPublishInput,
  } from "#lib/api/agentGroups.ts";
  import { agentMessagingAddressesQuery } from "#lib/api/agentMessaging.ts";

  let { enabled = false }: { enabled?: boolean } = $props();
  const groups = createQuery(() => agentGroupsOptions());
  const subscriptions = createQuery(() => agentSubscriptionsOptions());
  const addresses = agentMessagingAddressesQuery();
  const selectedSlug = $derived(page.url.searchParams.get("group") ?? groups.data?.groups[0]?.slug ?? "");
  const detail = createQuery(() => agentGroupOptions(selectedSlug));
  const createGroup = agentGroupCreateMutation();
  const publish = agentPublishMutation();
  const canManage = $derived($authStore.can("agent_messaging.manage"));
  const canMessageAgent = $derived($authStore.can("agent_portal.read") && $authStore.can("agent_portal.manage"));
  let slug = $state("");
  let title = $state("");
  let description = $state("");
  let createOpen = $state(false);
  let content = $state("");
  let recipientMode = $state("group");
  let deliveryTiming = $state<"immediate" | "after_turn">("after_turn");
  let subscriptionSearch = $state("");
  let receipt = $state<AgentPublication | null>(null);
  let sendError = $state<string | null>(null);
  let pendingAttempt = $state<AgentPublishInput | null>(null);
  const validSlug = $derived(/^[a-z0-9][a-z0-9._-]{0,63}$/.test(slug.trim()));
  const topic = $derived(recipientMode === "server" ? SERVER_TOPIC : selectedSlug ? `group:${selectedSlug}` : "");
  const maxContentBytes = $derived(groups.data?.max_publication_content_bytes ?? MAX_PUBLICATION_CONTENT_BYTES);
  const contentBytes = $derived(new TextEncoder().encode(content.trim()).byteLength);
  const contentTooLarge = $derived(contentBytes > maxContentBytes);
  const filteredSubscriptions = $derived((subscriptions.data?.subscriptions ?? []).filter((item) => {
    const text = [item.topic, item.subscriber_address, item.subscriber_engine, addressLabel(item.subscriber_address_id), topicLabel(item.topic)].join(" ").toLowerCase();
    return text.includes(subscriptionSearch.trim().toLowerCase());
  }));
  const draftChanged = $derived(pendingAttempt !== null && (pendingAttempt.topic !== topic || pendingAttempt.content !== content.trim() || (pendingAttempt.delivery_timing ?? "after_turn") !== deliveryTiming));
  const managedGroup = $derived(!!(detail.data?.group.workflow_managed || detail.data?.group.workflow_run_id));
  const composeUnavailable = $derived((recipientMode === "group" && managedGroup) || !enabled || !topic || (recipientMode === "group" && (!detail.data || detail.data.group.slug !== selectedSlug || detail.isError || groups.isError)));

  function selectGroup(value: string) {
    const url = new URL(page.url.href);
    url.searchParams.set("group", value);
    void goto(url, { reset: false });
  }
  function addressLabel(id: string): string {
    const peer = addresses.data?.addresses.find((item) => item.id === id);
    if (id === SERVER_TOPIC.slice(6)) return "Server";
    return peer?.alias ?? peer?.address ?? `agent:${id}`;
  }
  function topicLabel(value: string): string {
    if (value === SERVER_TOPIC) return "Server updates";
    if (value.startsWith("group:")) {
      const group = groups.data?.groups.find((item) => item.topic === value);
      return group?.title ?? value;
    }
    return value.startsWith("agent:") ? addressLabel(value.slice(6)) : value;
  }
  async function saveGroup(event: SubmitEvent) {
    event.preventDefault();
    if (!canManage || !enabled || !validSlug || !title.trim()) return;
    try {
      const result = await createGroup.mutateAsync({ slug: slug.trim(), title: title.trim(), ...(description.trim() ? { description: description.trim() } : {}) });
      selectGroup(result.group.slug);
      slug = ""; title = ""; description = ""; createOpen = false;
      toast.success(result.created ? "Group created; agents can subscribe" : "Group already exists");
    } catch (error) { toast.error(error instanceof Error ? error.message : "Could not create group"); }
  }
  async function send(event: SubmitEvent) {
    event.preventDefault();
    if (!canManage || composeUnavailable || !content.trim() || contentTooLarge || publish.isPending) return;
    if (!pendingAttempt || draftChanged) pendingAttempt = { topic, content: content.trim(), delivery_timing: deliveryTiming, client_message_id: crypto.randomUUID() };
    const attempt = pendingAttempt;
    sendError = null;
    try {
      const result = await publish.mutateAsync(attempt);
      receipt = result;
      // An edit made while a request is in flight belongs to the next message.
      if (topic === attempt.topic && content.trim() === attempt.content) content = "";
      pendingAttempt = null;
      toast.success(`${result.recipient_count} ${result.recipient_count === 1 ? "recipient" : "recipients"} queued`);
    } catch (error) { sendError = error instanceof Error ? error.message : "Publish failed"; }
  }
</script>

<section aria-label="Groups and subscriptions" class="space-y-5">
  <div class="flex flex-wrap items-start justify-between gap-3">
    <div>
      <h2 class="text-h2">Groups &amp; subscriptions</h2>
      <p class="text-body-sm text-muted-foreground">Persistent audiences across all agents. Agents choose which groups and individual agents they follow.</p>
    </div>
    {#if canManage}<Button variant="outline" disabled={!enabled} aria-expanded={createOpen} onclick={() => (createOpen = !createOpen)}>{createOpen ? "Close new group" : "New group"}</Button>{/if}
  </div>

  {#if createOpen && canManage}
    <form onsubmit={saveGroup} class="grid gap-3 rounded-md border p-3 sm:grid-cols-2" aria-label="Create group">
      <label class="text-body-sm">Group slug<Input class="mt-1" bind:value={slug} maxlength={64} placeholder="release-review" required /></label>
      <label class="text-body-sm">Group title<Input class="mt-1" bind:value={title} maxlength={120} placeholder="Release review" required /></label>
      <label class="text-body-sm sm:col-span-2">Description <span class="text-muted-foreground">(optional)</span><Input class="mt-1" bind:value={description} maxlength={1000} /></label>
      <p class="text-caption text-muted-foreground">Slugs use lowercase letters, digits, dot, underscore, or dash. Creating a group does not subscribe anyone.</p>
      <Button class="sm:justify-self-end" type="submit" disabled={!enabled || !validSlug || !title.trim() || createGroup.isPending}>{createGroup.isPending ? "Creating…" : "Create group"}</Button>
    </form>
  {/if}

  {#if groups.isError}
    <StateBlock state="error" cause={groups.error} message={`Could not load groups: ${groups.error.message}`} onRetry={() => groups.refetch()} retryLabel="Retry groups" />
  {/if}
  {#if groups.isPending}
    <StateBlock state="loading" rows={3} message="Loading groups" />
  {:else if !groups.isError && !groups.data?.groups.length}
    <p class="text-body-sm text-muted-foreground">No groups yet. Create an audience, then agents can opt in.</p>
  {/if}

  <div class="flex flex-wrap gap-2">
    {#each groups.data?.groups ?? [] as group (group.id)}
      <button
        type="button"
        class="min-w-0 rounded-md border px-3 py-2 text-left text-body-sm hover:bg-muted/40 {selectedSlug === group.slug ? 'border-primary bg-muted/30' : 'border-border'}"
        aria-pressed={selectedSlug === group.slug}
        title={group.description ?? group.topic}
        onclick={() => selectGroup(group.slug)}
      >
        <span class="break-words font-medium">{group.title}</span>
        <span class="ml-1 text-muted-foreground">{group.member_count} {group.builtin ? (group.member_count === 1 ? "agent" : "agents") : group.member_count === 1 ? "subscriber" : "subscribers"}</span>
      </button>
    {/each}
  </div>

  <div class="grid items-start gap-6 lg:grid-cols-2">
    <section class="min-w-0" aria-label="Group subscribers">
      <h3 class="text-h2">{detail.data?.group.title ?? "Group"} subscribers</h3>
      <p class="text-body-sm text-muted-foreground">{managedGroup ? "Membership and closure are controlled by the workflow run. Generic subscription changes cannot change run participation." : detail.data?.group.builtin ? "Built-in group: every agent belongs to it. Only the operator posts, to the agents online now; nobody is asked to reply." : "Membership belongs to each stable agent address. Reconnecting keeps the subscription."}</p>
      {#if detail.data?.group.workflow_run_id}<a class="mt-2 inline-flex min-h-9 items-center text-body-sm underline" href={resolve(`workflows/runs/${encodeURIComponent(detail.data.group.workflow_run_id)}`)}>Run report and membership</a><p class="text-caption text-muted-foreground">{detail.data.group.status === "closed" ? "Closed run group; history is retained." : "Open run group"}</p>{/if}
      {#if selectedSlug && detail.isError}
        <div class="mt-3"><StateBlock state="error" cause={detail.error} message={`Could not load subscribers: ${detail.error.message}`} onRetry={() => detail.refetch()} retryLabel="Retry subscribers" /></div>
      {:else if selectedSlug && detail.isPending}
        <div class="mt-3"><StateBlock state="loading" rows={2} message="Loading subscribers" /></div>
      {:else}
        <ul class="mt-2 divide-y divide-border">
          {#each detail.data?.members ?? [] as member (member.address_id)}
            <li class="py-2">
              <p class="flex flex-wrap items-center gap-2"><span class="break-all text-body font-medium">{member.alias ?? member.address}</span><Badge variant="outline">{engineLabel(member.engine)}</Badge></p>
              <p class="text-caption text-muted-foreground">Subscribed <Timestamp value={member.joined_at} /></p>
            </li>
          {:else}
            <li class="py-2 text-body-sm text-muted-foreground">{selectedSlug ? (managedGroup ? "No active subscriptions. The run report links to retained group history." : "No subscribers yet. Publications go only to agents who opt in.") : "Select a group to inspect its audience."}</li>
          {/each}
        </ul>
      {/if}
    </section>

    {#if canManage && !managedGroup}
      <section class="min-w-0" aria-labelledby="publish-heading">
        <h3 id="publish-heading" class="text-h2">Publish from Server</h3>
        <p class="text-body-sm text-muted-foreground">Each publication snapshots its subscribers and queues a separate ordered delivery per recipient.</p>
        <form onsubmit={send} class="mt-3 space-y-3">
          <div class="text-body-sm">
            <label class="block" for="publication-audience">Audience</label>
            <SimpleSelect id="publication-audience" aria-label="Publication audience" class="mt-1 w-full" bind:value={recipientMode} disabled={publish.isPending} options={[{ value: "group", label: `Selected group${selectedSlug ? `: ${detail.data?.group.title ?? selectedSlug}` : " (choose a group)"}` }, { value: "server", label: "Agents following Server" }]} />
          </div>
          <p class="break-all font-mono text-caption text-muted-foreground">{topic || "Choose a group above"}</p>
          <div class="text-body-sm">
            <label for="publication-timing">Delivery timing</label>
            <SimpleSelect id="publication-timing" class="mt-1 w-full" value={deliveryTiming} onValueChange={(value) => (deliveryTiming = value === "immediate" ? "immediate" : "after_turn")} disabled={publish.isPending} aria-describedby="publication-timing-help" options={[{ value: "after_turn", label: "After the current turn" }, { value: "immediate", label: "During the current turn" }]} />
          </div>
          <p id="publication-timing-help" class="text-body-sm text-muted-foreground">{deliveryTiming === "immediate" ? "Surface this update at the next supported boundary while current work keeps running. Only one immediate update is admitted while the recipient remains busy; further updates stay queued. A receiver without this capability keeps it queued until updated. Delivery is not a cancellation or a new task." : "Wait until the recipient finishes its current turn."}</p>
          <label class="block text-body-sm">Message to subscribers<Textarea class="mt-1" bind:value={content} placeholder="Share a scoped update…" maxlength={maxContentBytes} aria-describedby="publication-size" aria-invalid={contentTooLarge} rows={4} /></label>
          <p id="publication-size" class="text-caption" class:text-destructive={contentTooLarge} class:text-muted-foreground={!contentTooLarge}>{contentBytes.toLocaleString()} / {maxContentBytes.toLocaleString()} UTF-8 bytes{contentTooLarge ? " · Message exceeds the publication limit." : " · 24h delivery expiry"}</p>
          {#if sendError}
            <p role="alert" class="text-body-sm text-destructive">{sendError}</p>
            <p class="text-caption text-muted-foreground">Retrying this unchanged draft reuses its receipt ID to prevent duplicate publications.</p>
          {/if}
          {#if !enabled}<p class="text-caption text-warning-muted-foreground">Messages are off. Sending resumes when the fleet switch is enabled.</p>{/if}
          <div class="flex flex-wrap items-center justify-end gap-2">
            {#if canMessageAgent}<a class="mr-auto inline-flex items-center text-caption text-primary underline underline-offset-2" href={resolve("agents")}>Message one agent in Agents</a>{/if}
            <Button type="submit" disabled={composeUnavailable || !content.trim() || contentTooLarge || publish.isPending}>{publish.isPending ? "Publishing…" : sendError && !draftChanged ? "Retry publication" : "Publish to subscribers"}</Button>
          </div>
        </form>
        {#if receipt}
          <div class="mt-4 rounded-md border bg-muted/25 p-3" role="status" aria-label="Publication receipt">
            <p class="text-body font-medium">{receipt.recipient_count} {receipt.recipient_count === 1 ? "recipient" : "recipients"} queued{!receipt.created ? " · Existing publication" : ""}</p>
            <p class="text-body-sm text-muted-foreground">Requested timing: {(receipt.requested_delivery_timing ?? receipt.delivery_timing) === "immediate" ? "During the current turn" : "After the current turn"}. Queued is not yet delivered.</p>
            <p class="flex items-center gap-1 font-mono text-caption text-muted-foreground"><span class="min-w-0 break-all">{receipt.publication_id}</span><CopyButton value={receipt.publication_id} variant="ghost" size="icon" class="h-7 w-7 shrink-0" aria-label="Copy publication ID" toastMessage="Publication ID copied" /></p>
            <p class="text-caption text-muted-foreground">{topicLabel(receipt.topic)} · {receipt.skipped.length} skipped · Queued means waiting for engine acceptance.</p>
            <details class="mt-2">
              <summary class="cursor-pointer text-caption font-medium">Recipient receipts</summary>
              <ul class="mt-2 space-y-1 text-caption">
                {#each receipt.deliveries as delivery (delivery.address_id)}<li class="break-all">{addressLabel(delivery.address_id)} · queued{delivery.timing_fallback_reason === "receiver_capability_missing" ? " · Waiting for a receiver update" : ""} · {delivery.message_id}</li>{/each}
                {#each receipt.skipped as skipped (skipped.address_id)}<li class="break-all text-warning-muted-foreground">{addressLabel(skipped.address_id)} · skipped: {skipped.reason}</li>{/each}
              </ul>
            </details>
          </div>
        {/if}
      </section>
    {/if}
  </div>

  <section aria-labelledby="subscriptions-heading">
    <div class="flex flex-wrap items-start justify-between gap-3">
      <div>
        <h3 id="subscriptions-heading" class="text-h2">Subscription directory</h3>
        <p class="text-body-sm text-muted-foreground">Group memberships, individual agent follows, and Server followers. Direct messages work without a subscription.</p>
      </div>
      <Input class="w-full sm:w-64" aria-label="Find subscriptions" bind:value={subscriptionSearch} placeholder="Group, agent, or engine…" />
    </div>
    {#if subscriptions.isError}
      <div class="mt-3"><StateBlock state="error" cause={subscriptions.error} message={`Could not load subscriptions: ${subscriptions.error.message}`} onRetry={() => subscriptions.refetch()} retryLabel="Retry subscriptions" /></div>
    {:else if subscriptions.isPending}
      <div class="mt-3"><StateBlock state="loading" rows={3} message="Loading subscriptions" /></div>
    {:else}
      <ul class="mt-2 grid gap-x-6 divide-y divide-border sm:grid-cols-2">
        {#each filteredSubscriptions as subscription (`${subscription.subscriber_address_id}:${subscription.topic}`)}
          <li class="min-w-0 py-2">
            <p class="break-all text-body"><span class="font-medium">{addressLabel(subscription.subscriber_address_id)}</span> <span class="text-muted-foreground">follows</span> {topicLabel(subscription.topic)}</p>
            <p class="break-all font-mono text-caption text-muted-foreground">{engineLabel(subscription.subscriber_engine)} · {subscription.topic}</p>
          </li>
        {:else}
          <li class="flex flex-wrap items-center gap-2 py-2 text-body-sm text-muted-foreground">
            {#if subscriptionSearch}
              <span>No subscriptions match this search.</span>
              <Button size="sm" variant="outline" onclick={() => (subscriptionSearch = "")}>Clear search</Button>
            {:else}
              No subscriptions yet. Agents subscribe through their messaging tools.
            {/if}
          </li>
        {/each}
      </ul>
    {/if}
  </section>
</section>
