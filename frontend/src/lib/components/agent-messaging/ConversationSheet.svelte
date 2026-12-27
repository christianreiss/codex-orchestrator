<script lang="ts">
  /** One conversation in a side sheet, read as a thread. Its text needs `agent_messaging.reveal_content`; the server records each read. */
  import { createQuery } from "@tanstack/svelte-query";
  import { toast } from "svelte-sonner";
  import { agentConversationCancelMutation, agentMessagingTranscriptQuery, type AgentConversation } from "#lib/api/agentMessaging.ts";
  import { StateBlock, Timestamp } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import { CopyButton } from "#lib/components/ui/copy-button/index.ts";
  import * as Sheet from "#lib/components/ui/sheet/index.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { plural } from "#lib/verdict/verdict.ts";
  import MessageThread from "./MessageThread.svelte";
  import { betweenLabel } from "./messaging-words";

  let { open, conversation, onClose, onDeliveries }: { open: boolean; conversation: AgentConversation | null; onClose: () => void; onDeliveries: (id: string) => void } = $props();
  const canReveal = $derived($authStore.can("agent_messaging.reveal_content"));
  const canManage = $derived($authStore.can("agent_messaging.manage"));
  // The newest 250 messages, shown oldest first.
  const transcript = createQuery(() => agentMessagingTranscriptQuery({ conversationId: conversation?.id, limit: 250, enabled: open && canReveal && conversation !== null }));

  let asking = $state(false);
  const cancel = agentConversationCancelMutation({
    onSuccess: () => { asking = false; toast.success("Conversation canceled"); onClose(); },
  });
</script>

<Sheet.Root {open} onOpenChange={(next) => { if (!next) onClose(); }}>
  <Sheet.Content side="right" class="flex w-full flex-col gap-5 sm:max-w-2xl">
    {#if conversation}
      <Sheet.Header>
        <Sheet.Title class="[overflow-wrap:anywhere]">{betweenLabel(conversation)}</Sheet.Title>
        <Sheet.Description>
          {#if conversation.canceled_at}<span class="font-medium text-foreground">Canceled</span> <Timestamp value={conversation.canceled_at} />{conversation.canceled_by ? ` by ${conversation.canceled_by}` : ""}{conversation.cancel_reason ? `: ${conversation.cancel_reason}` : ""}{" · "}{/if}{plural(conversation.next_sequence - 1, "message", "messages")} since <Timestamp value={conversation.created_at} />
          <CopyButton value={conversation.id} variant="ghost" size="icon-sm" class="-my-2 align-middle" aria-label="Copy conversation id" toastMessage="Conversation id copied" />
        </Sheet.Description>
      </Sheet.Header>
      {#if !canReveal}
        <p class="flex-1 text-body-sm text-muted-foreground">Message text needs <code class="font-mono text-caption">agent_messaging.reveal_content</code>.</p>
      {:else if transcript.isPending}
        <StateBlock state="loading" rows={4} message="Loading the conversation" />
      {:else if transcript.isError}
        <StateBlock state="error" cause={transcript.error} message="Could not load the conversation" onRetry={() => void transcript.refetch()} />
      {:else if !transcript.data?.messages.length}
        <p class="flex-1 text-body text-muted-foreground">No messages in this conversation yet.</p>
      {:else}
        <MessageThread messages={transcript.data.messages} label={`Messages between ${betweenLabel(conversation)}`} follow class="min-h-0 flex-1" />
      {/if}
      <Sheet.Footer>
        {#if canManage && conversation.status === "open"}<Button variant="ghost" class="-ml-3 mr-auto hover:text-destructive" onclick={() => { cancel.reset(); asking = true; }}>Cancel conversation</Button>{/if}
        <Button variant="outline" onclick={() => onDeliveries(conversation.id)}>Open delivery log</Button>
      </Sheet.Footer>
    {/if}
  </Sheet.Content>
</Sheet.Root>

<ConfirmDialog
  open={asking}
  onClose={() => (asking = false)}
  title="Cancel this conversation?"
  description={conversation ? `${betweenLabel(conversation)} ends here, and everything not delivered yet is dropped.` : ""}
  confirmLabel="Cancel conversation"
  cancelLabel="Keep it"
  destructive
  busy={cancel.isPending}
  error={cancel.error?.message}
  onConfirm={() => { if (conversation) cancel.mutate({ id: conversation.id, reason: "Canceled from the Messaging page" }); }}
/>
