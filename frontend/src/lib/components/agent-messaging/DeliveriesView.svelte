<script lang="ts">
  /**
   * Every message with how its delivery stands: what needs the operator first, then what did not arrive, what
   * is on the way, and the rest. With `agent_messaging.reveal_content` a row shows its first words; each load is recorded.
   */
  import { createQuery, useQueryClient } from "@tanstack/svelte-query";
  import { toast } from "svelte-sonner";
  import {
    agentMessageRedriveMutation, agentMessagingKeys, agentMessagingMessagesQuery, agentMessagingTranscriptQuery, approveAgentFreshStart, discardAgentFreshStart,
    type AgentMessageMetadata,
  } from "#lib/api/agentMessaging.ts";
  import { ApiError } from "#lib/api/client.ts";
  import { StateBlock, Timestamp } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import * as Table from "#lib/components/ui/table/index.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import DeliverySheet from "./DeliverySheet.svelte";
  import HeldWork from "./HeldWork.svelte";
  import type { MessagingFilters } from "./messaging-filters.svelte";
  import MessagingList from "./MessagingList.svelte";
  import { DELIVERY_GROUPS, firstWords, kindWords, messageState, resentIds, routeLabel, routeOf, sortDeliveries } from "./messaging-words";
  import ReasonDialog from "./ReasonDialog.svelte";
  import Route from "./Route.svelte";

  type Props = { filters: MessagingFilters; enabled: boolean; count?: string; failed?: boolean; /** There is nothing here to search. */ bare?: boolean };
  let { filters, enabled, count = $bindable(), failed = $bindable(), bare = $bindable() }: Props = $props();
  const client = useQueryClient();
  const canReveal = $derived($authStore.can("agent_messaging.reveal_content"));
  const canManage = $derived($authStore.can("agent_messaging.manage"));

  const read = $derived(
    (canReveal ? agentMessagingTranscriptQuery : agentMessagingMessagesQuery)({
      conversationId: filters.validConversationId, messageId: filters.messageId, status: filters.messageStatus, needs: filters.needs,
      limit: filters.limit, participant: filters.participant, includeService: filters.includeService, enabled: filters.conversationIdValid,
    }),
  );
  const messages = createQuery(() => read);
  const listed = $derived(messages.data?.messages);
  const items = $derived(listed && sortDeliveries(listed));
  const resent = $derived(resentIds(listed ?? []));
  const stateOf = (message: AgentMessageMetadata) => messageState(message, resent);
  const held = (message: AgentMessageMetadata) => message.status === "queued" && !!message.quota_emulation_wait;
  // The server decides what it would accept; the console never offers a refused action.
  const waiting = $derived((listed ?? []).filter((message) => canManage && message.needs_fresh_start));
  const full = $derived((listed?.length ?? 0) >= filters.limit);
  $effect.pre(() => { count = full ? `Newest ${filters.limit}` : undefined; failed = messages.isError; bare = !items?.length && !messages.isPending; });
  /** A link or a filter that leaves only a part of the log says so, with the way back. */
  const scope = $derived(filters.messageId ? "One message and what belongs to it" : filters.needs ? "Only tasks that wait for a fresh start" : filters.validConversationId ? "Only one conversation" : null);

  let picked = $state<AgentMessageMetadata | null>(null);
  let open = $state(false);
  const selected = $derived(picked && (listed?.find((message) => message.id === picked!.id) ?? picked));

  let again = $state<AgentMessageMetadata | null>(null);
  let asking = $state(false);
  const redrive = agentMessageRedriveMutation({ onSuccess: () => { asking = false; open = false; toast.success("Sent again as a new message"); } });

  const refresh = () => client.invalidateQueries({ queryKey: agentMessagingKeys.all });
  /** A refused decision is made again about the task as the server has it now, so its row is read first. */
  function asItIsNow(message: AgentMessageMetadata, error: unknown): { message: AgentMessageMetadata | null; why: string } {
    const now = client.getQueryData<{ messages: AgentMessageMetadata[] }>(read.queryKey)?.messages.find((row) => row.id === message.id && row.needs_fresh_start);
    return {
      message: now ?? null,
      why: !now ? "The task no longer waits for a fresh start."
        : error instanceof ApiError && error.code === "agent_execution_version_conflict" ? "The task changed in the meantime. Confirm again to go on."
        : error instanceof Error ? error.message : "The server refused it.",
    };
  }

  /** `over`: there is nothing left to approve, or approving again would not be safe. */
  let fresh = $state<{ message: AgentMessageMetadata; busy: boolean; error: string | null; over: boolean } | null>(null);
  let reason = $state("");
  function askFresh(message: AgentMessageMetadata) {
    reason = "";
    fresh = { message, busy: false, error: null, over: false };
  }
  async function approve(why: string) {
    if (!fresh || fresh.busy || fresh.over) return;
    const { message } = fresh;
    fresh = { message, busy: true, error: null, over: false };
    try {
      await approveAgentFreshStart(message.id, message.execution_version ?? 1, why);
      toast.success("Fresh start approved");
      fresh = null;
      open = false;
      void refresh();
    } catch (error) {
      if (error instanceof ApiError && error.status < 500) {
        await refresh();
        const now = asItIsNow(message, error);
        fresh = { message: now.message ?? message, busy: false, error: now.why, over: !now.message };
        return;
      }
      // An answer the server never gave may still have been a yes: look first, never approve twice.
      fresh = { message, busy: false, over: true, error: `${error instanceof Error ? error.message : "Approval failed"} The outcome is unconfirmed. Close this and check the message before approving again.` };
      void refresh();
    }
  }

  // One dialog for one task or for every listed one; each is its own call with its own version.
  let discard = $state<{ messages: AgentMessageMetadata[]; busy: boolean; error: string | null } | null>(null);
  function askDiscard(targets: AgentMessageMetadata[]) {
    reason = "";
    discard = { messages: targets, busy: false, error: null };
  }
  async function discardAll(why: string) {
    if (!discard || discard.busy) return;
    const targets = discard.messages;
    discard = { messages: targets, busy: true, error: null };
    const failed: { message: AgentMessageMetadata; error: unknown }[] = [];
    for (const message of targets) {
      try {
        await discardAgentFreshStart(message.id, message.execution_version ?? 1, why);
      } catch (error) {
        failed.push({ message, error });
      }
    }
    await refresh();
    if (failed.length) {
      // Only what still waits stays in the dialog, so a second try never repeats a finished one.
      const left = failed.map(({ message, error }) => ({ route: routeOf(message), ...asItIsNow(message, error) }));
      const reasons = targets.length === 1 ? left[0]!.why : `${targets.length - failed.length} of ${targets.length} discarded. ${left.map(({ route, why }) => `${route}: ${why}`).join(" · ")}`;
      discard = { messages: left.flatMap(({ message }) => message ?? []), busy: false, error: reasons };
      return;
    }
    toast.success(targets.length === 1 ? "Task discarded" : `${targets.length} tasks discarded`);
    discard = null;
    open = false;
  }
</script>

{#snippet text(message: AgentMessageMetadata)}
  {#if message.content === undefined}<span class="text-muted-foreground">{kindWords(message.kind)}</span>{:else}{firstWords(message.content) || "No text"}{/if}
{/snippet}
{#snippet state(message: AgentMessageMetadata)}
  {@const now = stateOf(message)}
  <span class={now.dot === "failed" ? "font-medium text-destructive" : now.dot === "attention" ? "font-medium text-warning" : now.dot ? "text-foreground" : undefined}>{now.words}</span>{#if now.note && !held(message)}{" · "}{now.note}{/if}
{/snippet}
<!-- What can be done right here: only for work that waits for a person. -->
{#snippet help(message: AgentMessageMetadata)}
  {#if held(message)}<div class="mt-1.5"><HeldWork {message} {canManage} {enabled} /></div>
  {:else if canManage && message.needs_fresh_start}
    <div class="relative z-10 mt-2 flex flex-wrap gap-2">
      <Button size="sm" variant="outline" disabled={!enabled} onclick={() => askFresh(message)}>Approve fresh start</Button>
      <Button size="sm" variant="ghost" disabled={!enabled} onclick={() => askDiscard([message])}>Discard</Button>
    </div>
  {/if}
{/snippet}
<!-- An empty list has no toolbar, and with it no switch for them. -->
{#snippet ofTheServer()}<Button variant="outline" onclick={() => (filters.includeService = true)}>Show messages of the server</Button>{/snippet}

{#if scope}
  <div class="flex flex-wrap items-center gap-x-2 gap-y-1 text-body-sm text-muted-foreground">
    <span>{scope}</span><Button size="sm" variant="ghost" onclick={() => filters.openDeliveries()}>Show all deliveries</Button>
    {#if filters.needs && waiting.length > 1}<Button size="sm" variant="outline" class="ml-auto" disabled={!enabled} onclick={() => askDiscard(waiting)}>Discard all {waiting.length}</Button>{/if}
  </div>
{/if}
{#if !filters.conversationIdValid}
  <StateBlock state="empty" message="Enter a complete conversation id to see its messages" />
{:else}
  <MessagingList
    title="Deliveries" {items} key={(message) => message.id} heads={["From and to", "Message", "State", "Sent"]} widths={["w-[25%]", "w-[37%]", "w-[27%]"]}
    label={routeOf} dot={(message) => stateOf(message).dot} group={(message) => { const { group } = stateOf(message); return { id: group, label: DELIVERY_GROUPS[group] }; }}
    onOpen={(message) => { picked = message; open = true; }}
    loading={messages.isPending} error={messages.error ?? null} onRetry={() => void messages.refetch()}
    filtered={filters.narrowed && !filters.needs} onClear={() => filters.clear()}
    empty={filters.needs ? ["No task waits for a fresh start", "Tasks show up here when the session of their agent is gone."] : ["No messages yet", "What agents write to each other shows up here."]}
    emptyAction={filters.needs || filters.includeService ? undefined : ofTheServer}
  >
    {#snippet name(message)}<Route from={message.sender} to={message.target} />{/snippet}
    {#snippet cells(message)}
      <Table.Cell class="text-body-sm"><span class="line-clamp-1 [overflow-wrap:anywhere]">{@render text(message)}</span>{@render help(message)}</Table.Cell>
      <Table.Cell class="text-body-sm text-muted-foreground">{@render state(message)}</Table.Cell>
      <Table.Cell class="whitespace-nowrap text-body-sm text-muted-foreground"><Timestamp value={message.created_at} /></Table.Cell>
    {/snippet}
    {#snippet facts(message)}
      <p class="line-clamp-2 text-foreground [overflow-wrap:anywhere]">{@render text(message)}</p>
      <div class="fact-line"><span>{@render state(message)}</span><Timestamp value={message.created_at} /></div>
      {@render help(message)}
    {/snippet}
  </MessagingList>
  {#if !canReveal && items?.length}<p class="text-body-sm text-muted-foreground">Message text needs <code class="font-mono text-caption">agent_messaging.reveal_content</code>.</p>{/if}
  {#if full && filters.canShowMore}<Button variant="ghost" class="self-start" onclick={() => filters.showMore()}>Show more</Button>{/if}
{/if}

<DeliverySheet
  {open} message={selected} state={selected && stateOf(selected)} {canReveal} {canManage} {enabled} onClose={() => (open = false)}
  onApprove={askFresh} onDiscard={(message) => askDiscard([message])} onSendAgain={(message) => { redrive.reset(); again = message; asking = true; }}
  onConversation={(id) => { open = false; filters.openDeliveries(id); }}
/>

<ConfirmDialog
  open={asking}
  onClose={() => (asking = false)}
  title="Send this message again?"
  description={again ? `${routeLabel(again.target)} gets it once more as a new message. This one stays in the log.` : ""}
  confirmLabel="Send again"
  busy={redrive.isPending}
  error={redrive.error?.message}
  onConfirm={() => { if (again) redrive.mutate(again.id); }}
/>
<ReasonDialog
  open={fresh !== null}
  title="Approve one fresh start?"
  description={fresh ? `A new session of ${routeLabel(fresh.message.target)} takes over this one task.` : ""}
  label="Why is a fresh start authorized?"
  bind:value={reason}
  onClose={() => (fresh = null)}
  busy={fresh?.busy}
  error={fresh?.error}
  confirmDisabled={fresh?.over}
  confirmLabel="Approve fresh start"
  onConfirm={approve}
/>
<ReasonDialog
  open={discard !== null}
  title={discard && discard.messages.length > 1 ? `Discard ${discard.messages.length} tasks?` : "Discard this task?"}
  description="Nobody does it any more. The message stays in the log."
  label="Why is the work discarded?"
  bind:value={reason}
  onClose={() => (discard = null)}
  busy={discard?.busy}
  error={discard?.error}
  confirmDisabled={discard?.messages.length === 0}
  confirmLabel={discard && discard.messages.length > 1 ? `Discard ${discard.messages.length}` : "Discard task"}
  destructive
  onConfirm={discardAll}
/>
