<script lang="ts">
  import Timestamp from "$lib/components/page/Timestamp.svelte";
  /** The default Messages view: who is talking to whom, newest first. */
  import { createQuery } from "@tanstack/svelte-query";
  import { toast } from "svelte-sonner";
  import { Badge } from "$lib/components/ui/badge";
  import { Button } from "$lib/components/ui/button";
  import { CopyButton } from "$lib/components/ui/copy-button";
  import ConfirmDialog from "$lib/components/ui/confirm-dialog.svelte";
  import * as Table from "$lib/components/ui/table";
  import MessageSquare from "@lucide/svelte/icons/message-square";
  import { DataTable, ListDetail, StateBlock } from "$lib/components/page";
  import { reactiveOptions } from "$lib/components/projects/reactive-options.svelte";
  import { authStore } from "$lib/stores/auth";
  import { agentConversationCancelMutation, agentMessagingConversationsQuery, agentMessagingTranscriptQuery } from "$lib/api/agentMessaging";
  import type { AgentConversation } from "$lib/api/agentMessaging";
  import MessageThread from "./MessageThread.svelte";
  import { routeLabel } from "./messaging-labels";
  import type { MessagingFilters } from "./messaging-filters.svelte";

  let { filters }: { filters: MessagingFilters } = $props();

  const conversations = createQuery(
    reactiveOptions(() =>
      agentMessagingConversationsQuery({
        status: filters.conversationStatus === "all" ? undefined : filters.conversationStatus,
        limit: filters.limit,
        participant: filters.participant,
        includeService: filters.includeService,
      }),
    ),
  );
  const cancel = agentConversationCancelMutation();
  const canMutate = $derived($authStore.can("agent_messaging.manage"));
  const canReveal = $derived($authStore.can("agent_messaging.reveal_content"));

  let selected = $state<AgentConversation | null>(null);
  let detailOpen = $state(false);
  // The open conversation, decoded. Newest 250 messages, shown oldest first.
  const transcript = createQuery(
    reactiveOptions(() =>
      agentMessagingTranscriptQuery({ conversationId: selected?.id, limit: 250, enabled: detailOpen && canReveal && selected !== null }),
    ),
  );
  let cancelTarget = $state<AgentConversation | null>(null);

  function inspect(item: AgentConversation) {
    selected = item;
    detailOpen = true;
  }
  async function confirmCancel() {
    const item = cancelTarget;
    if (!item) return;
    try {
      await $cancel.mutateAsync({ id: item.id, reason: "Canceled from the Messages page" });
      toast.success("Conversation canceled");
      detailOpen = false;
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Conversation cancellation failed");
    } finally {
      cancelTarget = null;
    }
  }
  const title = (item: AgentConversation) => `${routeLabel(item.address_a)} ↔ ${routeLabel(item.address_b)}`;
  const items = $derived($conversations.data?.conversations);
</script>

<ListDetail bind:open={detailOpen} title={selected ? title(selected) : "Conversation"} description={selected ? `Conversation ${selected.id.slice(0, 8)}` : undefined}>
  {#snippet list()}
    <DataTable
      {items}
      loading={$conversations.isPending}
      error={$conversations.isError ? $conversations.error : null}
      onRetry={() => $conversations.refetch()}
      key={(item) => item.id}
      emptyTitle="No conversations"
      emptyDescription="Conversations start when one agent messages another."
      emptyIcon={MessageSquare}
      filtered={filters.conversationStatus !== "all" || filters.participant !== ""}
      onClearFilters={() => { filters.conversationStatus = "all"; filters.search = ""; }}
      caption="Conversations"
    >
      {#snippet head()}
        <Table.Head>Between</Table.Head>
        <Table.Head>Status</Table.Head>
        <Table.Head class="text-right">Messages</Table.Head>
        <Table.Head>Last activity</Table.Head>
        <Table.Head class="w-24"><span class="sr-only">Actions</span></Table.Head>
      {/snippet}
      {#snippet row(item)}
        <Table.Row class="cursor-pointer" onclick={() => inspect(item)}>
          <Table.Cell class="max-w-[22rem] font-medium"><button type="button" class="max-w-full truncate text-left underline-offset-4 hover:underline" onclick={(event) => { event.stopPropagation(); inspect(item); }}>{title(item)}</button></Table.Cell>
          <Table.Cell><Badge variant={item.status === "open" ? "success" : "secondary"}>{item.status}</Badge></Table.Cell>
          <Table.Cell class="text-right tabular-nums">{item.next_sequence - 1}</Table.Cell>
          <Table.Cell class="text-muted-foreground"><Timestamp value={item.last_activity_at} /></Table.Cell>
          <Table.Cell onclick={(event: MouseEvent) => event.stopPropagation()}>
            <Button size="sm" variant="outline" onclick={() => filters.openDeliveries(item.id)}>Deliveries</Button>
          </Table.Cell>
        </Table.Row>
      {/snippet}
    </DataTable>
  {/snippet}
  {#snippet detail()}
    {#if selected}
      <div class="flex h-full min-h-0 flex-col gap-3">
        <p class="text-caption text-muted-foreground">
          <Badge variant={selected.status === "open" ? "success" : "secondary"}>{selected.status}</Badge>
          · {selected.next_sequence - 1} messages · started <Timestamp value={selected.created_at} />
          {#if selected.canceled_at} · canceled <Timestamp value={selected.canceled_at} />{selected.canceled_by ? ` by ${selected.canceled_by}` : ""}{selected.cancel_reason ? ` · ${selected.cancel_reason}` : ""}{/if}
          <span class="inline-flex items-center gap-1 font-mono">· {selected.id.slice(0, 8)}<CopyButton value={selected.id} variant="ghost" size="icon" class="h-7 w-7 shrink-0" aria-label="Copy conversation ID" toastMessage="Conversation ID copied" /></span>
        </p>
        {#if !canReveal}
          <StateBlock state="denied" capability="agent_messaging.reveal_content" message="Message text is hidden" />
        {:else if $transcript.isPending}
          <StateBlock state="loading" />
        {:else if $transcript.isError}
          <StateBlock state="error" cause={$transcript.error} message={$transcript.error.message} onRetry={() => $transcript.refetch()} />
        {:else if !$transcript.data?.messages.length}
          <StateBlock state="empty" message="No messages in this conversation yet." />
        {:else}
          <MessageThread messages={$transcript.data.messages} label={`Messages between ${title(selected)}`} follow class="min-h-0 flex-1" />
        {/if}
      </div>
    {/if}
  {/snippet}
  {#snippet footer()}
    {#if selected}
      <Button variant="outline" onclick={() => { detailOpen = false; filters.openDeliveries(selected!.id); }}>Open delivery log</Button>
      {#if canMutate && selected.status === "open"}
        <Button variant="destructive" onclick={() => (cancelTarget = selected)}>Cancel conversation</Button>
      {/if}
    {/if}
  {/snippet}
</ListDetail>

<ConfirmDialog
  open={cancelTarget !== null}
  onClose={() => (cancelTarget = null)}
  title="Cancel this conversation?"
  description={cancelTarget ? `Cancel conversation ${cancelTarget.id.slice(0, 8)} and all undelivered work.` : ""}
  confirmLabel="Cancel conversation"
  cancelLabel="Keep it"
  destructive
  busy={$cancel.isPending}
  onConfirm={confirmCancel}
/>
