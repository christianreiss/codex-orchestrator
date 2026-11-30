<script lang="ts">
  import { tick, untrack, type Snippet } from "svelte";
  import InfoIcon from "@lucide/svelte/icons/info";
  import ChatUploads from "$lib/components/portal/ChatUploads.svelte";
  import Composer from "$lib/components/portal/Composer.svelte";
  import EngineAvatar from "$lib/components/portal/EngineAvatar.svelte";
  import Timeline from "$lib/components/portal/Timeline.svelte";
  import { Button } from "$lib/components/ui/button";
  import { Skeleton } from "$lib/components/ui/skeleton";
  import { authStore } from "$lib/stores/auth";
  import { visibleTimeline, eventText } from "$lib/portal/grouping";
  import type { ClientFeedState } from "$lib/portal/client-events";
  import type { PresenceTimings, TimelineSource } from "$lib/portal/types";
  import { sessionEventsQuery, withdrawMessageMutation, type AgentSessionRow } from "$lib/api/agentSessions";
  import { topologyQuery } from "$lib/api/topology";
  import type { StopTarget } from "$lib/api/agent-stop";
  import type { ConversationState } from "./conversation-state.svelte";
  import { conversationGate, deliveryWord, stateDetail, stateWord } from "./conversation-gate";
  import { deliveryIndex, mergeDelivery } from "$lib/agents/delivery";
  import type { MessageDelivery } from "$lib/agents/types";
  import { agentName } from "./session-text";
  import ConversationHeader from "./ConversationHeader.svelte";
  import DecisionBar from "./DecisionBar.svelte";
  import AgentInfoSheet from "./AgentInfoSheet.svelte";
  import StopAgentDialog from "./StopAgentDialog.svelte";

  type Props = {
    /** The selected direct session. */
    agent: AgentSessionRow;
    /** Server-corrected clock in ms and the presence thresholds. */
    now: number;
    timings: PresenceTimings;
    /** Agent sessions module switch. */
    enabled: boolean;
    /** Live timeline feed, owned by the workspace. */
    feedState: ClientFeedState | "idle";
    conversation: ConversationState;
    /** Daemon controls when shown inside Remote sessions. */
    remoteControls?: Snippet;
    remoteLive?: boolean;
    /** The heading the workspace focuses after selection. */
    heading?: HTMLHeadingElement | null;
    oninspect?: (id: string) => void;
    /** Open another session (planned reboot links). */
    onselect: (id: string) => void;
    /** Back to the list below lg. */
    onclose: () => void;
  };
  let {
    agent,
    now,
    timings,
    enabled,
    feedState,
    conversation,
    remoteControls,
    remoteLive = false,
    heading = $bindable(null),
    oninspect,
    onselect,
    onclose,
  }: Props = $props();

  const canManage = $derived($authStore.can("agent_portal.manage"));
  const canReadTranscript = $derived($authStore.can("agent_portal.reveal_transcript"));
  const name = $derived(agentName(agent));
  const gate = $derived(conversationGate(agent, name));
  const header = $derived(stateWord(agent, gate, now));
  // The query options store outlives this branch by a tick: when the selection
  // clears, it re-reads `agent` before the parent's `{#if}` removes this component.
  const events = sessionEventsQuery(() => canReadTranscript && enabled ? (agent?.id ?? null) : null);
  const deliveries = $derived<MessageDelivery[] | undefined>($events.data?.deliveries);
  const withdraw = withdrawMessageMutation();
  // Native process control and daemon links live in the topology snapshot;
  // without it (or without this agent in it) the stop dialog asks to close.
  const topology = topologyQuery();
  const topologyAgent = $derived(($topology.data?.agents ?? []).find((row) => row.id === agent.id) ?? null);
  const stopTarget = $derived<StopTarget>({ id: agent.id, name, host: agent.host ?? `host ${agent.host_id}`, daemon: topologyAgent?.daemon ?? null, native_control: topologyAgent?.native_control ?? null });
  let infoOpen = $state(false);
  let stopOpen = $state(false);

  let scrollToBottom: ((smooth: boolean) => void) | null = null;
  let lastTimelineSession: string | null = null;
  let lastCursor = 0;
  const timelineSource: TimelineSource = {
    get timeline() { return canReadTranscript ? ($events.data?.events ?? []) : []; },
    get now() { return now; },
    get atBottom() { return conversation.atBottom; },
    get missed() { return conversation.missed; },
    setAtBottom(value) { conversation.atBottom = value; if (value) conversation.missed = 0; },
    setScroller(fn) { scrollToBottom = fn; },
  };
  $effect(() => {
    const id = agent?.id;
    const data = $events.data;
    if (!id || !data) return;
    const tail = data.events.at(-1)?.cursor ?? 0;
    const changedSession = id !== lastTimelineSession;
    const follow = changedSession || untrack(() => conversation.atBottom);
    if (!changedSession && !follow && tail > lastCursor) {
      const count = visibleTimeline(data.events, agent.pending_prompt ?? null).filter((event) => event.cursor > lastCursor).length;
      conversation.missed = untrack(() => conversation.missed) + count;
    }
    lastTimelineSession = id;
    lastCursor = tail;
    if (follow) void tick().then(() => scrollToBottom?.(false));
  });

  let composerInput = $state<HTMLTextAreaElement | null>(null);
  const draft = $derived(conversation.draft(agent.id));
  const local = $derived(conversation.local[agent.id]);
  const prompt = $derived(agent.pending_prompt);
  const remoteReadOnly = $derived(Boolean(remoteControls) && !remoteLive);
  const composerReason = $derived(
    !enabled ? "Agent sessions are disabled. Your draft is kept."
      : prompt?.answer_mode === "buttons" ? "This question takes one of the choices above"
        // While a question is open the composer posts the answer, so it follows the answer rule.
        : prompt ? gate.answerReason
          : gate.composerReason,
  );
  const placeholder = $derived(prompt ? "Your answer" : agent.close?.state === "pending" ? "Closing — say something if you need to stop it" : `Message ${name}…`);

  const latestDelivery = $derived.by(() => {
    if (!canReadTranscript || !$events.data) return null;
    const own = $events.data.events.findLast((event) => event.type === "user_message");
    if (!own) return null;
    const id = (value: unknown) => (typeof value === "string" ? value : null);
    const status = mergeDelivery(id(own.payload.message_id), id(own.payload.client_message_id), deliveryIndex($events.data.events, deliveries));
    return status ? deliveryWord(status, name, now) : null;
  });
  const localText = $derived(
    local?.kind === "sending" ? "Sending…"
      : local?.kind === "not_sent" ? local.text
        : local?.kind === "unconfirmed" ? "Not confirmed"
          : local?.kind === "discarded" ? "Discarded" : "",
  );
  // The conversation's single polite live region (P1-9): the newest own
  // message's state, the local send state and new messages. Nothing else in
  // this conversation is a live region.
  const announcement = $derived([
    canReadTranscript && $events.isError ? ($events.data ? "Timeline refresh failed. Showing saved messages." : "Timeline could not be loaded.") : "",
    localText ? `Your message: ${localText}` : latestDelivery ? `Your latest message: ${latestDelivery}` : "",
    conversation.missed ? `${conversation.missed} new messages` : "",
  ].filter(Boolean).join(". "));

  function submit(text: string, currentQuestion = false) { return conversation.submit(agent, text, currentQuestion); }
  function focusComposer() { composerInput?.focus(); }
  async function withdrawMessage(messageId: string) { await $withdraw.mutateAsync({ id: agent.id, messageId }); }
</script>

<div id="client-detail" class="flex min-h-0 flex-1 flex-col">
  <p class="sr-only" aria-live="polite" aria-atomic="true" data-conversation-live>{announcement}</p>
  {#if remoteControls}
    <div class="flex shrink-0 items-center gap-2 border-b px-4 py-2">
      <EngineAvatar engine={agent.engine} presence={gate.presence} size="xs" logo />
      <p class="min-w-0 flex-1 truncate text-caption text-muted-foreground"><span class="font-medium text-foreground">{name}</span> · {agent.cwd}{#if remoteLive} · {header.word}{/if}</p>
      <Button variant="ghost" size="icon" class="h-8 w-8 shrink-0" aria-label="Agent info" onclick={() => (infoOpen = true)}><InfoIcon class="h-4 w-4" /></Button>
    </div>
  {:else}
    <ConversationHeader {agent} {name} stateCode={gate.state} word={header.word} tone={header.tone} presence={gate.presence} bind:heading {onclose} {oninspect}
      oninfo={() => (infoOpen = true)}
      onstop={canManage && enabled && !agent.ended_at ? () => (stopOpen = true) : undefined} />
  {/if}
  {#if agent.reboot}
    <div class="border-b bg-muted/20 px-4 py-2 text-caption">
      Planned reboot · {agent.reboot.state}
      {#if agent.reboot.new_session_id && agent.reboot.new_session_id !== agent.id}
        <button class="ml-2 underline" onclick={() => onselect(agent.reboot!.new_session_id!)}>Open resumed session</button>
      {:else if agent.reboot.old_session_id !== agent.id}
        <button class="ml-2 underline" onclick={() => onselect(agent.reboot!.old_session_id)}>Open previous session</button>
      {/if}
    </div>
  {/if}
  {#if !canReadTranscript}
    <div class="grid flex-1 place-content-center px-6 text-center"><h3 class="text-body-sm font-medium">Timeline hidden</h3><p class="mt-1 max-w-prose text-caption text-muted-foreground">Your account can view client status. Reading messages requires transcript access.</p></div>
  {:else}
    {#if $events.isError}<div class="flex items-center justify-between gap-2 border-b border-warning/20 bg-warning-muted px-4 py-1.5 text-caption"><span>{$events.data ? "Timeline refresh failed. Showing saved messages." : "Timeline could not be loaded."}</span><Button variant="ghost" size="sm" onclick={() => $events.refetch()} disabled={$events.isFetching}>Retry timeline</Button></div>{/if}
    {#if $events.isPending && !$events.data}<div class="flex-1 space-y-2 p-4" aria-busy="true" aria-label="Loading timeline">{#each Array(4) as _, i (i)}<Skeleton class="h-9 w-2/3 rounded-md {i % 2 ? 'ml-auto' : ''}" />{/each}</div>
    {:else if $events.data}{#key agent.id}<Timeline portal={timelineSource} {agent} {deliveries}
      onwithdraw={canManage && !remoteReadOnly ? withdrawMessage : undefined}
      onreply={remoteReadOnly ? undefined : cursor => { conversation.setReplyTarget(agent.id, cursor); focusComposer(); }} />{/key}
    {:else}<div class="flex-1"></div>{/if}
  {/if}
  <DecisionBar {agent} canAnswer={gate.canAnswer} answerReason={gate.answerReason} canAct={canManage && canReadTranscript && enabled && !remoteReadOnly} busy={conversation.sending}
    onchoice={(value) => void submit(value, true)} ontype={focusComposer} />
  {#if canReadTranscript && !remoteReadOnly && canManage}
    {#if local && local.kind !== "sending"}
      <div class="flex flex-wrap items-center gap-x-3 gap-y-1 border-t px-4 py-1.5 text-caption {local.kind === 'not_sent' ? 'bg-destructive-muted text-destructive-muted-foreground' : local.kind === 'unconfirmed' ? 'bg-warning-muted text-warning-muted-foreground' : 'text-muted-foreground'}" data-local-send={local.kind}>
        {#if local.kind === "not_sent"}
          <span class="font-medium">{local.text}{local.choice ? ` · “${local.choice}”` : ""}</span>
          {#if local.choice}<button type="button" class="min-h-8 underline underline-offset-4 pointer-coarse:min-h-11" disabled={conversation.sending} onclick={() => void submit(local.choice!, true)}>Try again</button>
          {:else}<button type="button" class="min-h-8 underline underline-offset-4 pointer-coarse:min-h-11" onclick={focusComposer}>Edit</button>{/if}
          <button type="button" class="min-h-8 underline underline-offset-4 pointer-coarse:min-h-11" onclick={() => conversation.discard(agent.id)}>Discard</button>
        {:else if local.kind === "unconfirmed"}
          <span class="font-medium">Not confirmed · {local.choice ? `sending “${local.choice}” again` : "sending the same text again"} retries the same request</span>
          {#if local.choice}<button type="button" class="min-h-8 underline underline-offset-4 pointer-coarse:min-h-11" disabled={conversation.sending} onclick={() => void submit(local.choice!, true)}>Try again</button>{/if}
          <button type="button" class="min-h-8 underline underline-offset-4 pointer-coarse:min-h-11" onclick={() => conversation.discard(agent.id)}>Discard</button>
        {:else if local.kind === "discarded"}
          <span class="font-medium">Discarded{local.unconfirmed ? " · it may still have been delivered" : ""}</span>
          <button type="button" class="min-h-8 underline underline-offset-4 pointer-coarse:min-h-11" onclick={() => { conversation.undoDiscard(agent.id); focusComposer(); }}>Undo</button>
        {/if}
      </div>
    {/if}
    {#if conversation.replyTargets[agent.id]}{@const original = timelineSource.timeline.find(e => e.cursor === conversation.replyTargets[agent.id])}<p class="border-t px-4 py-1 text-caption">Replying to {original?.type === "user_message" ? "You" : agent.launch_name || "Agent"}<span class="block line-clamp-2 break-words">{original ? eventText(original) : "Earlier message"}</span> <button type="button" onclick={() => conversation.setReplyTarget(agent.id, undefined)}>Cancel</button></p>{/if}
    {#snippet attachmentPicker()}
      {#key agent.id}
        <ChatUploads session={agent.id} items={conversation.uploads[agent.id] ?? []}
          onitems={(id, items) => conversation.setUploads(id, items)} disabled={conversation.sending} />
      {/key}
    {/snippet}
    <Composer attachments={attachmentPicker} hasAttachments={Boolean(conversation.uploads[agent.id]?.length)} sending={conversation.sending} {draft}
      blockedReason={composerReason} readOnly={agent.read_only} {placeholder}
      ondraft={(text) => conversation.setDraft(agent.id, text)} onsend={submit} bind:input={composerInput} />
  {/if}
  {#if remoteControls}{@render remoteControls()}{/if}
</div>

<AgentInfoSheet {agent} bind:open={infoOpen} {name} {now} detail={stateDetail(agent, gate)} ended={gate.state === "ended"} {feedState} {canManage} {canReadTranscript} {enabled} {oninspect} />
{#if !remoteControls}<StopAgentDialog agent={stopTarget} bind:open={stopOpen} />{/if}
