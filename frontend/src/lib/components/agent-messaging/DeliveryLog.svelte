<script lang="ts">
  import { api, ApiError } from "#lib/api/client.ts";
  import Timestamp from "#lib/components/page/Timestamp.svelte";
  /**
   * The delivery log: every message as a chat bubble with its decoded text and
   * time (one audited read per load, `agent_messaging.reveal_content`), the
   * per-message plumbing (status, attempts, errors) beneath it, plus redrive
   * and one-time fresh-start approval or discard. Without the content grant it falls back
   * to metadata only.
   */
  import { createMutation, createQuery, useQueryClient } from "@tanstack/svelte-query";
  import { page } from "$app/state";
  import { goto } from "$app/navigation";
  import { resolve } from "$app/paths";
  import { toast } from "svelte-sonner";
  import { Button } from "#lib/components/ui/button/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import { StateBlock } from "#lib/components/page/index.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { formatBytes } from "#lib/utils/format.ts";
  import {
    agentMessageRedriveMutation,
    agentMessagingKeys,
    agentMessagingMessagesQuery,
    agentMessagingTranscriptQuery,
    approveAgentFreshStart,
    discardAgentFreshStart,
    type AgentMessageMetadata,
  } from "#lib/api/agentMessaging.ts";
  import MessageThread from "./MessageThread.svelte";
  import { deliveryErrorNote } from "./delivery-notes";
  import ReasonDialog from "./ReasonDialog.svelte";
  import type { MessagingFilters } from "./messaging-filters.svelte";

  let { filters, enabled }: { filters: MessagingFilters; enabled: boolean } = $props();

  const queryClient = useQueryClient();
  const messageId = $derived(page.url.searchParams.get("message_id") ?? undefined);
  const canReveal = $derived($authStore.can("agent_messaging.reveal_content"));
  // With the content grant the log reads decoded bodies; without it, metadata only.
  const messages = createQuery(
    () =>
      (canReveal ? agentMessagingTranscriptQuery : agentMessagingMessagesQuery)({
        conversationId: filters.validConversationId,
        messageId,
        status: filters.messageStatus === "all" || filters.needs ? undefined : filters.messageStatus,
        needs: filters.needs || undefined,
        limit: filters.limit,
        participant: filters.participant,
        includeService: filters.includeService,
        enabled: filters.conversationIdValid,
      }),
  );
  const redrive = agentMessageRedriveMutation();
  const quotaRetry = createMutation(() => ({
    mutationFn: (id: string) => api.post(`/admin/agent-messaging/messages/${id}/quota-retry`, {}),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: agentMessagingKeys.all }),
  }));
  const canMutate = $derived($authStore.can("agent_messaging.manage"));

  let redriveTarget = $state<AgentMessageMetadata | null>(null);
  let freshTarget = $state<AgentMessageMetadata | null>(null);
  let freshReason = $state("");
  let freshBusy = $state(false);
  let freshError = $state<string | null>(null);
  let freshUncertain = $state(false);
  // One discard dialog for one item or every listed one; each is its own call.
  let discardTargets = $state<AgentMessageMetadata[] | null>(null);
  let discardReason = $state("");
  let discardBusy = $state(false);
  let discardError = $state<string | null>(null);

  function clearMessageLink() {
    const url = new URL(page.url.href);
    url.searchParams.delete("message_id");
    void goto(url, { replace: true, reset: false });
  }

  async function redriveMessage(item: AgentMessageMetadata) {
    try {
      await redrive.mutateAsync(item.id);
      toast.success("Message redriven as a new ordered delivery");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Redrive failed");
    } finally {
      redriveTarget = null;
    }
  }

  async function approveFresh(item: AgentMessageMetadata, reason: string) {
    if (freshBusy || freshUncertain) return;
    freshBusy = true; freshError = null;
    try {
      await approveAgentFreshStart(item.id, item.execution_version ?? 1, reason);
      await queryClient.invalidateQueries({ queryKey: agentMessagingKeys.all });
      toast.success("One replacement session approved");
      freshTarget = null;
    } catch (error) {
      freshUncertain = !(error instanceof ApiError && error.status < 500);
      freshError = `${error instanceof Error ? error.message : "Approval failed"}${freshUncertain ? " The outcome is unconfirmed. Close this dialog and inspect the refreshed delivery before approving again." : ""}`;
      void queryClient.invalidateQueries({ queryKey: agentMessagingKeys.all });
    } finally {
      freshBusy = false;
    }
  }

  function openDiscard(targets: AgentMessageMetadata[]) {
    discardReason = "";
    discardError = null;
    discardTargets = targets;
  }

  async function discardFresh(targets: AgentMessageMetadata[], reason: string) {
    if (discardBusy) return;
    discardBusy = true; discardError = null;
    const failed: string[] = [];
    for (const item of targets) {
      try {
        await discardAgentFreshStart(item.id, item.execution_version ?? 1, reason);
      } catch (error) {
        failed.push(`${item.id.slice(0, 8)}: ${error instanceof Error ? error.message : "Discard failed"}`);
      }
    }
    await queryClient.invalidateQueries({ queryKey: agentMessagingKeys.all });
    discardBusy = false;
    const done = targets.length - failed.length;
    if (failed.length) {
      discardError = `${done} of ${targets.length} discarded. ${failed.join(" · ")}`;
      return;
    }
    toast.success(done === 1 ? "Work discarded" : `${done} work items discarded`);
    discardTargets = null;
  }

  // The server decides what it would accept; the console never offers a refused action.
  const needsFreshStart = (m: AgentMessageMetadata) => canMutate && m.needs_fresh_start === true;
  const canRedrive = (m: AgentMessageMetadata) => canMutate && m.redrivable === true;
  const waiting = $derived((messages.data?.messages ?? []).filter(needsFreshStart));
  const retained = (id: string) => resolve(`agent-messaging?view=deliveries&message_id=${id}`);
</script>

{#snippet plumbing(message: AgentMessageMetadata)}
  {@const note = deliveryErrorNote(message.status, message.last_error_code)}
  <div class="space-y-1 text-caption text-muted-foreground">
    {#if message.work_kind || message.kind === "request" || message.kind === "schedule"}
      {@const report = message.task_results?.at(-1)?.task_result}
      <p>Task: {report?.status ?? message.task_result_status ?? "unknown"}{#if report?.summary}{" · "}{report.summary}{/if} · agent report</p>
    {/if}
    {#if message.kind === "presence_notice"}<p>Recipient returned · informational · only for the sender’s current session · no reply required</p>{/if}
    {#if message.timing_fallback_reason === "receiver_capability_missing"}<p>Waiting for a receiver update; immediate delivery is not available yet.</p>{/if}
    {#if message.quota_emulation_wait && message.status === 'queued'}
      <p>{#if message.quota_emulation_wait.manual_resume}Retry requested — awaiting the original receiver{:else}Held by emulated quota · reset <Timestamp value={message.quota_emulation_wait.reset_at} /> · original session retained{/if}</p>
      {#if canMutate && !message.quota_emulation_wait.manual_resume}<Button size="sm" variant="outline" disabled={quotaRetry.isPending || !enabled} onclick={() => quotaRetry.mutate(message.id)}>Retry held work</Button>{/if}
      {#if quotaRetry.isError && quotaRetry.variables === message.id}<p role="alert" class="text-destructive">{quotaRetry.error.message}</p>{/if}
    {/if}
    {#if note}<p class={note.tone === "failed" ? "text-destructive" : undefined}>{note.text}</p>{/if}
    {#if message.kind === "digest"}<p><a data-sveltekit-reload class="underline" href={retained(message.id)}>View retained originals</a></p>{/if}
    {#if message.digest_id}<p>Retained original · <a data-sveltekit-reload class="underline" href={retained(message.digest_id)}>digest and originals</a> · presentation is not a read receipt</p>{/if}
    {#if message.superseded_by_id}<p>Superseded by <a data-sveltekit-reload class="underline" href={retained(message.superseded_by_id)}>{message.superseded_by_id}</a> · original retained</p>{/if}
    {#if needsFreshStart(message) || canRedrive(message)}
      <div class="flex flex-wrap gap-2 pt-1">
        {#if needsFreshStart(message)}<Button size="sm" variant="outline" disabled={freshBusy || !enabled} onclick={() => { freshReason = ""; freshError = null; freshUncertain = false; freshTarget = message; }}>Approve one fresh start</Button>{/if}
        {#if needsFreshStart(message)}<Button size="sm" variant="outline" disabled={discardBusy || !enabled} onclick={() => openDiscard([message])}>Discard</Button>{/if}
        {#if canRedrive(message)}<Button size="sm" variant="outline" disabled={redrive.isPending || !enabled} onclick={() => (redriveTarget = message)}>Redrive</Button>{/if}
      </div>
    {/if}
    <details>
      <summary class="w-fit cursor-pointer select-none underline-offset-4 hover:underline pointer-coarse:min-h-11">Delivery details</summary>
      <p>#{message.sequence} · {message.kind} · {message.delivery_class ?? "information"} · {formatBytes(message.content_bytes)} · attempt {message.attempts} · {message.status}</p>
      <p>Requested delivery: {message.delivery_timing === "immediate" ? "During the current turn" : "After the current turn"}</p>
      {#if (message.event_count ?? 1) > 1}<p>{message.event_count} grouped events · first <Timestamp value={message.event_first_at ?? message.created_at} /> · last <Timestamp value={message.event_last_at ?? message.created_at} /></p>{/if}
      {#if message.last_error_code}<p>Last error code: <span class="font-mono">{message.last_error_code}</span></p>{/if}
      <p class="break-all font-mono">{message.id}</p>
    </details>
  </div>
{/snippet}

<section aria-labelledby="deliveries-heading" class="space-y-2">
  <div>
    <h2 id="deliveries-heading" class="text-h2">Delivery log</h2>
    <p class="text-body-sm text-muted-foreground">
      {#if canReveal}The newest messages in time order, as the agents wrote them. Each load is audited.{:else}Every message with its delivery status. Message text needs the content permission.{/if}
    </p>
    {#if filters.needs && waiting.length > 1}
      <p class="mt-2"><Button size="sm" variant="outline" disabled={discardBusy || !enabled} onclick={() => openDiscard(waiting)}>Discard all {waiting.length}</Button></p>
    {/if}
    {#if messageId}
      <p class="mt-1 text-caption text-muted-foreground">Showing linked message history · {messageId} <Button size="sm" variant="ghost" onclick={clearMessageLink}>Clear filter</Button></p>
    {/if}
  </div>
  {#if !filters.conversationIdValid}
    <StateBlock state="empty" message="Enter a complete conversation UUID to load deliveries." />
  {:else if messages.isPending}
    <StateBlock state="loading" />
  {:else if messages.isError}
    <StateBlock state="error" cause={messages.error} message={messages.error.message} onRetry={() => messages.refetch()} />
  {:else if !messages.data?.messages.length}
    <StateBlock state="empty" message={filters.needs ? "No work is waiting for a fresh-start approval" : "No deliveries"} />
  {:else}
    <MessageThread messages={messages.data.messages} label="Delivery log messages" class="rounded-md border p-3" detail={plumbing} />
  {/if}
</section>

<ConfirmDialog
  open={redriveTarget !== null}
  onClose={() => (redriveTarget = null)}
  title="Redrive this message?"
  description={redriveTarget ? `Create an explicit redrive of ${redriveTarget.id.slice(0, 8)}. The original remains terminal for audit.` : ""}
  confirmLabel="Redrive message"
  busy={redrive.isPending}
  onConfirm={() => { if (redriveTarget) void redriveMessage(redriveTarget); }}
/>
<ReasonDialog
  open={freshTarget !== null}
  title="Approve one fresh start"
  description="Approve one replacement session for this work only."
  label="Why is a fresh start authorized?"
  bind:value={freshReason}
  onClose={() => { if (!freshBusy) freshTarget = null; }}
  busy={freshBusy}
  error={freshError}
  confirmDisabled={freshUncertain}
  confirmLabel="Approve fresh start"
  onConfirm={(reason) => { if (freshTarget) void approveFresh(freshTarget, reason); }}
/>
<ReasonDialog
  open={discardTargets !== null}
  title={discardTargets && discardTargets.length > 1 ? `Discard ${discardTargets.length} work items` : "Discard this work"}
  description="Cancels the work instead of starting a replacement session. Nothing runs it again; the delivery stays in the log for audit."
  label="Why is the work discarded?"
  bind:value={discardReason}
  onClose={() => { if (!discardBusy) discardTargets = null; }}
  busy={discardBusy}
  error={discardError}
  confirmLabel={discardTargets && discardTargets.length > 1 ? `Discard ${discardTargets.length}` : "Discard work"}
  onConfirm={(reason) => { if (discardTargets) void discardFresh(discardTargets, reason); }}
/>
