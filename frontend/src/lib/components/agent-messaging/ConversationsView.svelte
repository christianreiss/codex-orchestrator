<script lang="ts">
  /** Who talks to whom: what waits for the operator first, then the newest. A conversation with a message that did not arrive says so; the row opens the thread. */
  import { createQuery } from "@tanstack/svelte-query";
  import { agentMessagingConversationsQuery, agentMessagingMessagesQuery, type AgentConversation } from "#lib/api/agentMessaging.ts";
  import { StateBlock, Timestamp } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import * as Table from "#lib/components/ui/table/index.ts";
  import { plural } from "#lib/verdict/verdict.ts";
  import ConversationSheet from "./ConversationSheet.svelte";
  import type { MessagingFilters } from "./messaging-filters.svelte";
  import MessagingList from "./MessagingList.svelte";
  import { betweenLabel, conversationMarks, conversationState, DELIVERY_GROUPS } from "./messaging-words";
  import Route from "./Route.svelte";

  type Props = { filters: MessagingFilters; count?: string; failed?: boolean; /** There is nothing here to search. */ bare?: boolean };
  let { filters, count = $bindable(), failed = $bindable(), bare = $bindable() }: Props = $props();

  const shared = $derived({ limit: filters.limit, participant: filters.participant, includeService: filters.includeService });
  const conversations = createQuery(() => agentMessagingConversationsQuery({ ...shared, status: filters.conversationState === "all" ? undefined : filters.conversationState }));
  // Delivery states only, never text: what is stuck shows in the list without opening each thread.
  const recent = createQuery(() => agentMessagingMessagesQuery(shared));
  const all = $derived(conversations.data?.conversations);
  const marks = $derived(conversationMarks(recent.data?.messages ?? []));
  const needsYou = (item: AgentConversation) => !!marks.get(item.id)?.needs;
  const waiting = $derived(all?.some(needsYou));
  const items = $derived(waiting ? all?.toSorted((a, b) => Number(needsYou(b)) - Number(needsYou(a))) : all);
  const section = (item: AgentConversation) => (needsYou(item) ? { id: "needs", label: DELIVERY_GROUPS.needs } : { id: "recent", label: "Recent" });
  const stateOf = (item: AgentConversation) => conversationState(item.status, marks.get(item.id));
  const full = $derived((items?.length ?? 0) >= filters.limit);
  $effect.pre(() => { count = full ? `Newest ${filters.limit}` : undefined; failed = conversations.isError; bare = !items?.length && !conversations.isPending; });

  let picked = $state<AgentConversation | null>(null);
  let open = $state(false);
  // The open thread follows the live list, so a conversation that ends meanwhile loses its Cancel action.
  const selected = $derived(picked && (items?.find((item) => item.id === picked!.id) ?? picked));
</script>

{#snippet state(item: AgentConversation)}
  {@const now = stateOf(item)}
  {#if now.words}<span class={now.dot === "failed" ? "font-medium text-destructive" : now.dot === "attention" ? "font-medium text-warning" : undefined}>{now.words}</span>{/if}
{/snippet}

<!-- An empty list has no toolbar, and with it no switch for them. -->
{#snippet ofTheServer()}<Button variant="outline" onclick={() => (filters.includeService = true)}>Show messages of the server</Button>{/snippet}

{#if recent.isError && items?.length}<StateBlock state="error" cause={recent.error} message="Could not load which messages are stuck" onRetry={() => void recent.refetch()} />{/if}
<MessagingList
  title="Conversations" {items} key={(item) => item.id} heads={["Between", "State", "Messages", "Last activity"]} widths={["w-[52%]", "", "pr-10 text-right"]}
  label={betweenLabel} dot={(item) => stateOf(item).dot} group={waiting ? section : undefined} onOpen={(item) => { picked = item; open = true; }}
  loading={conversations.isPending} error={conversations.error ?? null} onRetry={() => void conversations.refetch()}
  filtered={filters.narrowed} onClear={() => filters.clear()} empty={["No conversations", "They start when one agent writes to another."]} emptyAction={filters.includeService ? undefined : ofTheServer}
>
  {#snippet name(item)}<Route from={item.address_a} to={item.address_b} both />{/snippet}
  {#snippet cells(item)}
    <Table.Cell class="whitespace-nowrap text-body-sm text-muted-foreground">{@render state(item)}</Table.Cell>
    <Table.Cell class="pr-10 text-right text-body-sm tabular-nums text-muted-foreground">{item.next_sequence - 1}</Table.Cell>
    <Table.Cell class="whitespace-nowrap text-body-sm text-muted-foreground"><Timestamp value={item.last_activity_at} /></Table.Cell>
  {/snippet}
  {#snippet facts(item)}<div class="fact-line">{@render state(item)}<span>{plural(item.next_sequence - 1, "message", "messages")}</span><Timestamp value={item.last_activity_at} /></div>{/snippet}
</MessagingList>
{#if full && filters.canShowMore}<Button variant="ghost" class="self-start" onclick={() => filters.showMore()}>Show more</Button>{/if}

<ConversationSheet {open} conversation={selected} onClose={() => (open = false)} onDeliveries={(id) => { open = false; filters.openDeliveries(id); }} />
