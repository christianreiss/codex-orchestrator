<script lang="ts">
  /**
   * One direct conversation: its header, the timeline, what the agent waits for, and the composer. Who may send
   * what comes from the gate; drafts, uploads and unsent messages live in the workspace's conversation state.
   */
  import { tick, untrack } from "svelte";
  import ChatUploads from "#lib/components/portal/ChatUploads.svelte";
  import Composer from "#lib/components/portal/Composer.svelte";
  import ReplyTarget from "#lib/components/portal/ReplyTarget.svelte";
  import Timeline from "#lib/components/portal/Timeline.svelte";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { Skeleton } from "#lib/components/ui/skeleton/index.ts";
  import { WarningIcon } from "#lib/verdict/tone-icons.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { visibleTimeline, eventText } from "#lib/portal/grouping.ts";
  import type { ClientFeedState } from "#lib/portal/client-events.ts";
  import type { TimelineSource } from "#lib/portal/types.ts";
  import { acknowledgeImportantMutation, dismissAttentionMutation, resolveNoticeMutation, sessionEventsQuery, withdrawMessageMutation, type AgentSessionRow } from "#lib/api/agentSessions.ts";
  import { topologyQuery } from "#lib/api/topology.ts";
  import { requestCloseOf, type StopTarget } from "#lib/api/agent-stop.ts";
  import type { ConversationState } from "./conversation-state.svelte";
  import { conversationGate, deliveryWord, stateDetail, stateWord } from "./conversation-gate";
  import { deliveryIndex, mergeDelivery, type DeliveryStatus } from "#lib/agents/delivery.ts";
  import { daemonLadder, remoteState, type DaemonLink } from "#lib/agents/daemon.ts";
  import type { MessageDelivery } from "#lib/agents/types.ts";
  import { agentName } from "./session-text";
  import { term } from "#lib/agents/vocabulary.ts";
  import ConversationHeader from "./ConversationHeader.svelte";
  import DecisionBar from "./DecisionBar.svelte";
  import AgentInfoSheet from "./AgentInfoSheet.svelte";
  import StopAgentDialog from "./StopAgentDialog.svelte";

  type Props = {
    /** The selected direct session. */
    agent: AgentSessionRow;
    /** Server-corrected clock in ms. */
    now: number;
    /** Agent sessions module switch. */
    enabled: boolean;
    /** Live timeline feed, owned by the workspace. */
    feedState: ClientFeedState | "idle";
    conversation: ConversationState;
    /** The daemon session behind this conversation (one join with the list), or null. */
    daemon?: DaemonLink | null;
    /** The operator may manage daemon sessions (`agent_messaging.manage`): approve plans, stop. */
    canRemoteManage?: boolean;
    /** The heading the workspace focuses after selection. */
    heading?: HTMLHeadingElement | null;
    oninspect?: (id: string) => void;
    /** Open another session (planned reboot links). */
    onselect: (id: string) => void;
    /** Back to the list below lg. */
    onclose: () => void;
    /** Beside the Graph: a close button of this name instead of the way back. */
    closeLabel?: string;
  };
  let {
    agent,
    now,
    enabled,
    feedState,
    conversation,
    daemon = null,
    canRemoteManage = false,
    heading = $bindable(null),
    oninspect,
    onselect,
    onclose,
    closeLabel,
  }: Props = $props();

  const canManage = $derived($authStore.can("agent_portal.manage"));
  const canReadTranscript = $derived($authStore.can("agent_portal.reveal_transcript"));
  const name = $derived(agentName(agent));
  const gate = $derived(conversationGate(agent, name, daemon, now));
  const header = $derived(stateWord(agent, gate, now));
  /** No Portal session is bound yet: no timeline, no Portal routes. */
  const standIn = $derived(daemon?.standIn === true);
  const events = sessionEventsQuery(() => canReadTranscript && enabled && !standIn ? agent.id : null);
  const deliveries = $derived<MessageDelivery[] | undefined>(events.data?.deliveries);
  const withdraw = withdrawMessageMutation();
  const resolveNotice = resolveNoticeMutation();
  const dismissAttention = dismissAttentionMutation();
  const acknowledgeImportant = acknowledgeImportantMutation();
  // Native process control and daemon links live in the topology snapshot;
  // without it (or without this agent in it) the stop dialog asks to close.
  const topology = topologyQuery();
  const topologyAgent = $derived((topology.data?.agents ?? []).find((row) => row.id === agent.id) ?? null);
  const stopTarget = $derived<StopTarget>({ id: agent.id, name, host: agent.host ?? `host ${agent.host_id}`, daemon: topologyAgent?.daemon ?? null, native_control: topologyAgent?.native_control ?? null, request_close: topologyAgent?.actions?.request_close ?? requestCloseOf(agent), state: gate.state });
  // A daemon conversation stops through its daemon session, also before a Portal session is bound.
  const remoteStop = $derived(daemon && !["closed", "failed", "unknown", "stopping"].includes(daemon.remote.status)
    ? { id: daemon.remote.id, title: daemon.remote.title, host: daemon.host?.fqdn ?? "this host" } : null);
  const canStop = $derived(daemon ? Boolean(remoteStop) && canRemoteManage : canManage && enabled && !agent.ended_at);
  const approval = $derived(daemon ? conversation.approvals[daemon.remote.id] : undefined);
  const approveReason = $derived(!daemon?.plan ? "" : ["running", "queued", "stopping"].includes(daemon.remote.status) ? "Wait until the agent has finished presenting its plan." : gate.composerReason);
  let infoOpen = $state(false);
  let stopOpen = $state(false);

  let scrollToBottom: ((smooth: boolean) => void) | null = null;
  let lastTimelineSession: string | null = null;
  let lastCursor = 0;
  const timelineSource: TimelineSource = {
    get timeline() { return canReadTranscript ? (events.data?.events ?? []) : []; },
    get now() { return now; },
    get atBottom() { return conversation.atBottom; },
    get missed() { return conversation.missed; },
    setAtBottom(value) { conversation.atBottom = value; if (value) conversation.missed = 0; },
    setScroller(fn) { scrollToBottom = fn; },
  };
  $effect(() => {
    const id = agent?.id;
    const data = events.data;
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
  const composerReason = $derived(
    !enabled ? "Agent sessions are disabled. Your draft is kept."
      : daemon && !canRemoteManage && conversation.resumes(agent) ? "Waking or continuing this session needs remote session management."
      : prompt?.answer_mode === "buttons" ? "This question takes one of the choices above"
        // While a question is open the composer posts the answer, so it follows the answer rule.
        : prompt ? (gate.canAnswerText ? "" : gate.answerReason)
          : gate.composerReason,
  );
  const placeholder = $derived(prompt && prompt.answer_mode !== "buttons" ? "Your answer" : agent.close?.state === "pending" ? "Closing — say something if you need to stop it" : `Message ${name}…`);

  /**
   * The daemon resume ladder (Android §1.6) for the newest own message the
   * server has no S6 delivery for: a resume is a transcript event, so the word
   * comes from the daemon's status.
   */
  const ladder = $derived.by<{ cursor: number; status: DeliveryStatus } | null>(() => {
    if (!daemon || !events.data) return null;
    const own = events.data.events.findLast((event) => event.type === "user_message");
    const kind = daemonLadder(daemon.remote.status, events.data.events);
    return own && kind ? { cursor: own.cursor, status: { kind, reason: null, attempts: 0, retryAt: null, since: null } } : null;
  });
  const latestDelivery = $derived.by(() => {
    if (!canReadTranscript || !events.data) return null;
    const own = events.data.events.findLast((event) => event.type === "user_message");
    if (!own) return null;
    const id = (value: unknown) => (typeof value === "string" ? value : null);
    const status = mergeDelivery(id(own.payload.message_id), id(own.payload.client_message_id), deliveryIndex(events.data.events, deliveries))
      ?? (ladder?.cursor === own.cursor ? ladder.status : null);
    return status ? deliveryWord(status, name, now) : null;
  });
  const localText = $derived(
    local?.kind === "sending" ? (conversation.resumes(agent) ? term("delivery", "waking") ?? "Sending…" : "Sending…")
      : local?.kind === "not_sent" ? local.text
        : local?.kind === "unconfirmed" ? "Not confirmed"
          : local?.kind === "discarded" ? "Discarded" : "",
  );
  // The conversation's single polite live region (P1-9): the newest own
  // message's state, the local send state and new messages. Nothing else in
  // this conversation is a live region.
  const announcement = $derived([
    canReadTranscript && events.isError ? (events.data ? "Could not refresh the conversation. Showing the last messages." : "Could not load the conversation.") : "",
    localText ? `Your message: ${localText}` : latestDelivery ? `Your latest message: ${latestDelivery}` : "",
    conversation.missed ? `${conversation.missed} new messages` : "",
  ].filter(Boolean).join(". "));

  /** A message wakes or restarts the daemon conversation rather than reaching the Portal session. */
  const resumes = $derived(conversation.resumes(agent));
  function submit(text: string, currentQuestion = false) { return conversation.submit(agent, text, currentQuestion); }
  function focusComposer() { composerInput?.focus(); }
  async function withdrawMessage(messageId: string) { await withdraw.mutateAsync({ id: agent.id, messageId }); }
  async function markNoticeResolved(noticeId: string) { await resolveNotice.mutateAsync({ id: agent.id, noticeId }); }
  async function dismissApproval(cursor: number) { await dismissAttention.mutateAsync({ id: agent.id, cursor }); }
  async function acknowledge(cursor: number) { await acknowledgeImportant.mutateAsync({ id: agent.id, cursor }); }
</script>

<div id="client-detail" class="flex min-h-0 flex-1 flex-col">
  <p class="sr-only" aria-live="polite" aria-atomic="true" data-conversation-live>{announcement}</p>
  <ConversationHeader {agent} {name} stateCode={gate.state} word={header.word} tone={header.tone} presence={gate.presence} bind:heading {onclose} {closeLabel}
    oninspect={standIn ? undefined : oninspect}
    oninfo={() => (infoOpen = true)}
    onstop={canStop ? () => (stopOpen = true) : undefined} />
  {#if agent.reboot}
    <p class="flex flex-wrap items-center gap-x-2 border-b px-4 py-2 text-body-sm text-muted-foreground lg:px-5">
      Planned reboot · {agent.reboot.state.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase())}
      {#if agent.reboot.new_session_id && agent.reboot.new_session_id !== agent.id}<button type="button" class="link min-h-6" onclick={() => onselect(agent.reboot!.new_session_id!)}>Open resumed session</button>
      {:else if agent.reboot.old_session_id !== agent.id}<button type="button" class="link min-h-6" onclick={() => onselect(agent.reboot!.old_session_id)}>Open previous session</button>{/if}
    </p>
  {/if}
  {#if standIn && daemon}
    {@const status = remoteState(daemon.remote.status)}
    <div class="grid flex-1 place-content-center px-6 text-center" data-daemon-status={daemon.remote.status}><h3>{status.label}</h3><p class="mx-auto mt-1 max-w-prose text-body text-muted-foreground">{daemon.continuable ? "Its conversation is no longer listed. Continue to start it again from its native transcript." : status.detail}</p></div>
  {:else if !canReadTranscript}
    <div class="grid flex-1 place-content-center px-6 text-center"><h3>Timeline hidden</h3><p class="mt-1 max-w-prose text-body text-muted-foreground">Reading messages needs transcript access.</p></div>
  {:else}
    {#if events.isError}<p class="flex flex-wrap items-center gap-x-3 border-b bg-muted px-4 py-1 text-body-sm text-muted-foreground lg:px-5">{events.data ? "Could not refresh the conversation. Showing the last messages." : "Could not load the conversation."}<Button variant="ghost" size="sm" class="-ml-1.5 text-foreground" onclick={() => events.refetch()} disabled={events.isFetching}>Retry timeline</Button></p>{/if}
    {#if events.isPending && !events.data}<div class="flex-1 px-[min(1rem,5vw)] pt-8 sm:px-6" aria-busy="true" aria-label="Loading timeline"><div class="mx-auto max-w-[75ch] space-y-6 text-body-lg">{#each ["w-2/3", "ml-auto w-1/3", "w-3/4", "ml-auto w-2/5"] as width (width)}<Skeleton class="h-11 rounded-2xl {width}" />{/each}</div></div>
    {:else if events.data}{#key agent.id}<Timeline portal={timelineSource} {agent} {deliveries} {ladder} working={gate.state === "working"}
      onwithdraw={canManage ? withdrawMessage : undefined}
      onresolvenotice={canManage ? markNoticeResolved : undefined}
      onacknowledge={canManage ? acknowledge : undefined}
      onreply={resumes ? undefined : cursor => { conversation.setReplyTarget(agent.id, cursor); focusComposer(); }} />{/key}
    {:else}<div class="flex-1"></div>{/if}
  {/if}
  <DecisionBar {agent} canAnswer={gate.canAnswer} canType={gate.canAnswerText} answerReason={gate.answerReason} canAct={canManage && canReadTranscript && enabled} busy={conversation.sending}
    onchoice={(value) => { heading?.focus({ preventScroll: true }); void submit(value, true); }} ontype={focusComposer} ondismiss={canManage ? dismissApproval : undefined} plan={daemon?.plan && canRemoteManage && canReadTranscript ? approvePlan : undefined} />
  {#if canReadTranscript && canManage}
    <div class="shrink-0 px-[min(1rem,5vw)] pb-[max(0.25rem,env(safe-area-inset-bottom))] pt-2 sm:px-6"><div class="mx-auto max-w-[75ch]">
      {#if local && local.kind !== "sending"}
        <div class="flex flex-wrap items-center gap-x-1 pb-1.5 text-body-sm" data-local-send={local.kind}>
          {#if local.kind !== "discarded"}<WarningIcon class="h-4 w-4 shrink-0 {local.kind === 'not_sent' ? 'text-destructive' : 'text-warning'}" aria-hidden="true" />{/if}
          {#if local.kind === "not_sent"}
            <span class="mr-1.5 font-medium text-destructive">{local.text}{local.choice ? ` · “${local.choice}”` : ""}</span>
            {#if local.choice}{@render again(local.choice)}
            {:else}<Button variant="ghost" size="sm" onclick={focusComposer}>Edit</Button>{/if}
            {@render discard()}
          {:else if local.kind === "unconfirmed"}
            <span class="mr-1.5 font-medium text-warning">Not confirmed · {local.choice ? `sending “${local.choice}” again` : "sending the same text again"} retries the same request</span>
            {#if local.choice}{@render again(local.choice)}{/if}
            {@render discard()}
          {:else if local.kind === "discarded"}
            <span class="mr-1.5 text-muted-foreground">Discarded{local.unconfirmed ? " · it may still have been delivered" : ""}</span>
            <Button variant="ghost" size="sm" onclick={() => { conversation.undoDiscard(agent.id); focusComposer(); }}>Undo</Button>
          {/if}
        </div>
      {/if}
      <Composer {attachments} context={conversation.replyTargets[agent.id] ? replying : undefined} hasAttachments={Boolean(conversation.uploads[agent.id]?.length)} sending={conversation.sending} {draft}
        blockedReason={composerReason} readOnly={agent.read_only && !resumes} {placeholder}
        hint={resumes && gate.composerHint ? `${gate.composerHint} · text only` : gate.composerHint}
        sendLabel={gate.sendability === "restarts" ? "Continue" : "Send"}
        ondraft={(text) => conversation.setDraft(agent.id, text)} onsend={submit} bind:input={composerInput} />
    </div></div>
  {/if}
</div>

{#snippet again(choice: string)}<Button variant="ghost" size="sm" disabled={conversation.sending} onclick={() => void submit(choice, true)}>Try again</Button>{/snippet}
{#snippet discard()}<Button variant="ghost" size="sm" onclick={() => conversation.discard(agent.id)}>Discard</Button>{/snippet}

{#snippet attachments()}
  {#key agent.id}
    <ChatUploads session={agent.id} items={conversation.uploads[agent.id] ?? []}
      onitems={(id, items) => conversation.setUploads(id, items)} disabled={conversation.sending || Boolean(resumes)} />
  {/key}
{/snippet}

{#snippet replying()}
  {@const original = timelineSource.timeline.find((event) => event.cursor === conversation.replyTargets[agent.id])}
  <ReplyTarget name={original?.type === "user_message" ? "You" : agent.launch_name || "Agent"} text={original ? eventText(original) : "Earlier message"} oncancel={() => conversation.setReplyTarget(agent.id, undefined)} />
{/snippet}

{#snippet approvePlan()}
  <div class="flex flex-col gap-1">
    <Button class="pointer-coarse:min-h-11" disabled={Boolean(approveReason) || approval?.state === "pending" || conversation.sending}
      onclick={() => daemon && void conversation.approvePlan(agent, daemon)}>{approval?.state === "pending" ? "Approving…" : "Approve plan"}</Button>
    {#if approval?.state === "failed"}<p class="text-body-sm text-destructive">{approval.message}</p>{/if}
  </div>
{/snippet}

<AgentInfoSheet {agent} bind:open={infoOpen} {name} {now} detail={stateDetail(agent, gate)} {feedState} {canManage} {canReadTranscript} {enabled} {daemon} {canRemoteManage} {oninspect} />
<StopAgentDialog agent={standIn ? null : stopTarget} remote={remoteStop} bind:open={stopOpen} />
