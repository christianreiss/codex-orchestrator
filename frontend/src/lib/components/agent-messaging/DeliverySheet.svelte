<script lang="ts">
  /** One message in a side sheet: what it says, how its delivery stands and why, and what the operator can do about it. */
  import { resolve } from "$app/paths";
  import type { AgentMessageMetadata } from "#lib/api/agentMessaging.ts";
  import { Fact, Facts, ReadOnly, StatusDot, Timestamp } from "#lib/components/page/index.ts";
  import MessageContent from "#lib/components/portal/MessageContent.svelte";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { CopyButton } from "#lib/components/ui/copy-button/index.ts";
  import * as Sheet from "#lib/components/ui/sheet/index.ts";
  import { formatBytes } from "#lib/utils/format.ts";
  import HeldWork from "./HeldWork.svelte";
  import { kindWords, routeOf, taskReport, type MessageState } from "./messaging-words";

  type Props = {
    open: boolean;
    message: AgentMessageMetadata | null;
    state: MessageState | null;
    canReveal: boolean;
    canManage: boolean;
    enabled: boolean;
    onClose: () => void;
    onApprove: (message: AgentMessageMetadata) => void;
    onDiscard: (message: AgentMessageMetadata) => void;
    onSendAgain: (message: AgentMessageMetadata) => void;
    onConversation: (id: string) => void;
  };
  let { open, message, state, canReveal, canManage, enabled, onClose, onApprove, onDiscard, onSendAgain, onConversation }: Props = $props();

  const report = $derived(message && taskReport(message));
  const actions = $derived(!!message && (message.needs_fresh_start === true || message.redrivable === true));
  const ended = $derived(message && (message.completed_at ?? message.dead_at ?? message.ambiguous_at ?? message.expired_at ?? message.canceled_at));
</script>

<!-- The other message opens in the list behind the sheet. -->
{#snippet related(id: string, text: string)}<a class="link" href={resolve(`agent-messaging?view=deliveries&message_id=${id}`)} onclick={onClose}>{text}</a>{/snippet}

<Sheet.Root {open} onOpenChange={(next) => { if (!next) onClose(); }}>
  <Sheet.Content side="right" class="flex w-full flex-col gap-6 sm:max-w-xl">
    {#if message && state}
      <Sheet.Header>
        <Sheet.Title class="[overflow-wrap:anywhere]">{routeOf(message)}</Sheet.Title>
        <Sheet.Description>
          <span class="flex flex-wrap items-baseline gap-x-2">
            {#if state.dot}<StatusDot state={state.dot} class="translate-y-[-1px]" />{/if}
            <span class={state.dot === "failed" ? "font-medium text-destructive" : "font-medium text-foreground"}>{state.words}</span>
            {#if state.note && !message.quota_emulation_wait}<span>{state.note}</span>{/if}
          </span>
        </Sheet.Description>
      </Sheet.Header>

      {#if message.status === "queued"}<HeldWork {message} {canManage} {enabled} />{/if}
      {#if message.content !== undefined}<div class="rounded-xl bg-secondary px-4 py-3"><MessageContent text={message.content} /></div>
      {:else if !canReveal}<p class="text-body-sm text-muted-foreground">Message text needs <code class="font-mono text-caption">agent_messaging.reveal_content</code>.</p>{/if}

      <Facts>
        {#if report}<Fact label="Result, by the agent">{report.words}{#if report.summary}<span class="text-muted-foreground">: {report.summary}</span>{/if}</Fact>{/if}
        <Fact label="Sent"><Timestamp value={message.created_at} />{#if (message.event_count ?? 1) > 1}<span class="block text-body-sm text-muted-foreground">{message.event_count} events in one, from <Timestamp value={message.event_first_at ?? message.created_at} absolute /> to <Timestamp value={message.event_last_at ?? message.created_at} absolute /></span>{/if}</Fact>
        {#if ended}<Fact label={state.group === "done" ? "Settled" : "Given up"}><Timestamp value={ended} /></Fact>{:else if message.expires_at}<Fact label="Kept until"><Timestamp value={message.expires_at} /></Fact>{/if}
        <Fact label="Attempts" value={message.attempts} />
        <Fact label="Arrives">{message.delivery_timing === "immediate" ? "During the current turn" : "After the current turn"}</Fact>
        <Fact label="Kind">{kindWords(message.kind)}<span class="text-muted-foreground">, {message.delivery_class ?? "information"}, {formatBytes(message.content_bytes)}</span></Fact>
        {#if message.kind === "presence_notice"}<Fact label="Meant for">The sender's current session; it asks for no reply</Fact>{/if}
        {#if message.last_error_code}<Fact label="Error code"><span class="font-mono text-body-sm [overflow-wrap:anywhere]">{#each message.last_error_code.split(/(?<=_)/) as part, index (index)}{part}<wbr />{/each}</span></Fact>{/if}
        {#if message.kind === "digest"}<Fact label="Digest">{@render related(message.id, "Show the original messages")}</Fact>{/if}
        {#if message.digest_id}<Fact label="Digest">{@render related(message.digest_id, "Show the digest it came in")}<span class="block text-body-sm text-muted-foreground">Delivered in a digest does not mean read.</span></Fact>{/if}
        {#if message.superseded_by_id}<Fact label="Replaced by">{@render related(message.superseded_by_id, "Show the newer message")}</Fact>{/if}
        <Fact label="Conversation">Message {message.sequence}{" · "}<button type="button" class="link" onclick={() => onConversation(message.conversation_id)}>Show all its messages</button></Fact>
        <Fact label="Message id"><span class="flex items-start gap-1"><span class="min-w-0 break-all font-mono text-body-sm">{message.id}</span><CopyButton value={message.id} variant="ghost" size="icon-sm" class="-my-1.5 shrink-0" aria-label="Copy message id" toastMessage="Message id copied" /></span></Fact>
      </Facts>

      {#if actions}
        <Sheet.Footer>
          {#if !canManage}<ReadOnly needs="agent_messaging.manage" class="mr-auto" />
          {:else}
            {#if message.needs_fresh_start}<Button variant="ghost" class="-ml-3 mr-auto hover:text-destructive" disabled={!enabled} onclick={() => onDiscard(message)}>Discard</Button>{/if}
            {#if message.redrivable}<Button variant="outline" disabled={!enabled} onclick={() => onSendAgain(message)}>Send again</Button>{/if}
            {#if message.needs_fresh_start}<Button disabled={!enabled} onclick={() => onApprove(message)}>Approve fresh start</Button>{/if}
          {/if}
        </Sheet.Footer>
      {/if}
    {/if}
  </Sheet.Content>
</Sheet.Root>
