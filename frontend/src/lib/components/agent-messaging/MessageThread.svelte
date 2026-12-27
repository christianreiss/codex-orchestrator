<script lang="ts">
  /**
   * Agent-to-agent messages as a chat: decoded text with the time, oldest first. In each conversation the
   * agent that spoke first sits on the left and the other on the right; the name shows where the speaker
   * changes, and a state only where a message did not simply arrive.
   */
  import { tick } from "svelte";
  import type { AgentMessageMetadata } from "#lib/api/agentMessaging.ts";
  import DaySeparator from "#lib/components/portal/DaySeparator.svelte";
  import MessageContent from "#lib/components/portal/MessageContent.svelte";
  import { dayKey, dayLabel } from "#lib/portal/grouping.ts";
  import { cn } from "#lib/utils/cn.ts";
  import { formatDateTime, formatTime } from "#lib/utils/format.ts";
  import { messageState, resentIds, settledBadly } from "./messaging-words";
  import Peer from "./Peer.svelte";

  type Props = {
    messages: AgentMessageMetadata[];
    /** Accessible name of the thread. */
    label: string;
    /** Own the scrolling and keep the newest message in view while the reader is at the bottom. */
    follow?: boolean;
    class?: string;
  };
  let { messages, label, follow = false, class: className }: Props = $props();

  const ordered = $derived([...messages].sort((a, b) => (a.conversation_id === b.conversation_id ? a.sequence - b.sequence : a.created_at.localeCompare(b.created_at))));
  // The left speaker of each conversation is whoever spoke first in view.
  const leftOf = $derived.by(() => {
    const map = new Map<string, string>();
    for (const message of ordered) if (!map.has(message.conversation_id)) map.set(message.conversation_id, message.sender.id);
    return map;
  });
  const resent = $derived(resentIds(messages));
  const rows = $derived(
    ordered.map((message, index) => {
      const previous = ordered[index - 1];
      const day = !previous || dayKey(previous.created_at) !== dayKey(message.created_at) ? dayLabel(message.created_at) : null;
      return {
        message,
        day,
        state: messageState(message, resent),
        right: leftOf.get(message.conversation_id) !== message.sender.id,
        named: day !== null || previous!.sender.id !== message.sender.id || previous!.conversation_id !== message.conversation_id,
      };
    }),
  );
  const mixed = $derived(leftOf.size > 1);

  let scroller = $state<HTMLDivElement | null>(null);
  let pinned = true;
  function onScroll() {
    if (scroller) pinned = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 48;
  }
  // Open at the newest message; later arrivals follow only a reader already at the bottom (INT-8).
  $effect(() => {
    void rows.length;
    if (!follow || !scroller || !pinned) return;
    void tick().then(() => { if (scroller) scroller.scrollTop = scroller.scrollHeight; });
  });
</script>

{#snippet thread()}
  <ol class="flex flex-col gap-1" aria-label={follow ? undefined : label}>
    {#each rows as { message, day, state, right, named } (message.id)}
      {#if day}<li><DaySeparator label={day} /></li>{/if}
      <li class={cn("flex min-w-0 flex-col", right ? "items-end" : "items-start")}>
        {#if named}<span class="mt-3 flex max-w-[85%] items-center gap-1.5 px-1 text-body-sm font-medium"><Peer address={message.sender} />{#if mixed}{" "}<span class="text-muted-foreground">→</span> <Peer address={message.target} class="font-normal text-muted-foreground" />{/if}</span>{/if}
        <div class={cn("min-w-0 max-w-[85%] rounded-2xl px-4 py-2.5", "bg-secondary", right ? "rounded-br-md" : "rounded-bl-md")}>
          {#if message.content !== undefined}<MessageContent text={message.content} />{:else}<p class="text-body-sm text-muted-foreground">Content hidden</p>{/if}
        </div>
        <span class="px-1 text-caption text-muted-foreground">
          <time datetime={message.created_at} title={formatDateTime(message.created_at)}>{formatTime(message.created_at, { zone: false })}</time>{#if state.group !== "done" || settledBadly(message.status) || message.status === "canceled"}<span class={state.dot === "failed" ? "font-medium text-destructive" : state.dot === "attention" ? "font-medium text-foreground" : undefined}>{" · "}{state.words}</span>{#if state.note}{", "}{state.note}{/if}{/if}
        </span>
      </li>
    {/each}
  </ol>
{/snippet}

{#if follow}
  <!-- svelte-ignore a11y_no_noninteractive_tabindex (The scrollable transcript needs keyboard focus for arrow and PageDown scrolling.) -->
  <div
    bind:this={scroller}
    onscroll={onScroll}
    role="region"
    aria-label={label}
    tabindex="0"
    class={cn("relative overflow-y-auto overscroll-contain pr-1 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring", className)}
  >
    {@render thread()}
  </div>
{:else}
  <div class={className}>{@render thread()}</div>
{/if}
