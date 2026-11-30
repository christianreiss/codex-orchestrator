<script lang="ts">
  import { formatDateTime } from "$lib/utils/format";
  import { tick, untrack, type Snippet } from "svelte";
  import InfoIcon from "@lucide/svelte/icons/info";
  import ChevronLeftIcon from "@lucide/svelte/icons/chevron-left";
  import { toast } from "svelte-sonner";
  import { engineLabel } from "$lib/constants/engines";
  import ChatUploads from "$lib/components/portal/ChatUploads.svelte";
  import Composer from "$lib/components/portal/Composer.svelte";
  import AttentionCard from "$lib/components/portal/AttentionCard.svelte";
  import EngineAvatar from "$lib/components/portal/EngineAvatar.svelte";
  import Timeline from "$lib/components/portal/Timeline.svelte";
  import { Button } from "$lib/components/ui/button";
  import { CopyButton } from "$lib/components/ui/copy-button";
  import { Skeleton } from "$lib/components/ui/skeleton";
  import { authStore } from "$lib/stores/auth";
  import { shortAge } from "$lib/portal/browser";
  import { presenceView } from "$lib/portal/presence";
  import { visibleTimeline, eventText } from "$lib/portal/grouping";
  import type { ClientFeedState } from "$lib/portal/client-events";
  import type { PresenceTimings, TimelineSource } from "$lib/portal/types";
  import { reconnectReceiverMutation, requestCloseMutation, sessionEventsQuery, type AgentSessionRow } from "$lib/api/agentSessions";
  import { deliveryFailed, type ConversationState } from "./conversation-state.svelte";
  import { agentName, sessionPreview as preview } from "./session-text";

  type Props = {
    /** The selected direct session. */
    agent: AgentSessionRow;
    /** Server-corrected clock in ms and the presence thresholds. */
    now: number;
    timings: PresenceTimings;
    /** Agent sessions module switch. */
    enabled: boolean;
    /** List refresh failed, status is stale or the module is off. */
    actionsUnavailable: boolean;
    /** Composer footer text while sending is blocked. */
    disabledReason: string;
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
    /** Open the workspace's force-close dialog for this session. */
    onforceclose: (agent: AgentSessionRow) => void;
    /** A force close is in flight. */
    forcing?: boolean;
  };
  let {
    agent,
    now,
    timings,
    enabled,
    actionsUnavailable,
    disabledReason,
    feedState,
    conversation,
    remoteControls,
    remoteLive = false,
    heading = $bindable(null),
    oninspect,
    onselect,
    onclose,
    onforceclose,
    forcing = false,
  }: Props = $props();

  const canManage = $derived($authStore.can("agent_portal.manage"));
  const canReadTranscript = $derived($authStore.can("agent_portal.reveal_transcript"));
  const view = $derived(presenceView(agent, now, timings));
  const reconnectReceiver = reconnectReceiverMutation();
  const cooperativeClose = requestCloseMutation({
    onSuccess: (result) => deliveryFailed(result) ? toast.warning("The close request was not delivered. Try again if it is still needed.") : toast.success("Close request recorded"),
    onError: (error) => toast.error(error.message),
  });
  // The query options store outlives this branch by a tick: when the selection
  // clears, it re-reads `agent` before the parent's `{#if}` removes this component.
  const events = sessionEventsQuery(() => canReadTranscript && enabled ? (agent?.id ?? null) : null);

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
  const retryingDraft = $derived(conversation.retrying(agent.id));
  function submit(text: string, currentQuestion = false) { return conversation.submit(agent, text, currentQuestion); }
  function onreply(option?: string) { if (option) void submit(option, true); else composerInput?.focus(); }
  function age(value: string | null, clock = now) { return value ? shortAge(value, clock) || "unknown" : "unknown"; }
  function exactTime(value: string | null) { return formatDateTime(value) || "Not reported"; }
</script>

<div id="client-detail" class="flex min-h-0 flex-1 flex-col">
  {#if remoteControls}
    <div class="flex shrink-0 items-center gap-2 border-b px-4 py-2">
      <EngineAvatar engine={agent.engine} presence={view.presence} size="xs" logo />
      <p class="min-w-0 flex-1 truncate text-caption text-muted-foreground"><span class="font-medium text-foreground">{agentName(agent)}</span> · {agent.cwd}{#if remoteLive} · {view.label}{/if}</p>
      <Button variant="ghost" size="icon" class="h-8 w-8 shrink-0" aria-expanded={conversation.detailsOpen} aria-controls="client-info" aria-label="Session details" onclick={() => conversation.detailsOpen = !conversation.detailsOpen}><InfoIcon class="h-4 w-4" /></Button>
    </div>
  {:else}
  <header class="flex shrink-0 items-center gap-2 border-b px-2 py-1.5 sm:px-4">
    <Button variant="ghost" size="icon" class="lg:hidden" aria-label="Agents" onclick={onclose}><ChevronLeftIcon class="h-5 w-5" /></Button>
    <EngineAvatar engine={agent.engine} presence={view.presence} size="xs" logo />
    <div class="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2">
      <h2 bind:this={heading} tabindex="-1" class="min-w-0 break-words text-body font-semibold focus-visible:ring-2 focus-visible:ring-ring">{agentName(agent)}</h2><!-- slop-ok: programmatic focus target (tabindex=-1) -->
      <span class="text-caption text-muted-foreground">{engineLabel(agent.engine)} · {view.label}{agent.read_only ? " · Read-only" : ""}</span>
      {#if canReadTranscript && feedState === "reconnecting"}<span class="text-caption text-warning">Live updates reconnecting</span>{/if}
    </div>
    <Button variant="ghost" size="icon" aria-expanded={conversation.detailsOpen} aria-controls="client-info" aria-label="Session details" onclick={() => conversation.detailsOpen = !conversation.detailsOpen}><InfoIcon class="h-4 w-4" /></Button>
  </header>
  {/if}
  {#if agent.reboot}
    <div class="border-b bg-muted/20 px-4 py-2 text-caption" role="status">
      Planned reboot · {agent.reboot.state}
      {#if agent.reboot.new_session_id && agent.reboot.new_session_id !== agent.id}
        <button class="ml-2 underline" onclick={() => onselect(agent.reboot!.new_session_id!)}>Open resumed session</button>
      {:else if agent.reboot.old_session_id !== agent.id}
        <button class="ml-2 underline" onclick={() => onselect(agent.reboot!.old_session_id)}>Open previous session</button>
      {/if}
    </div>
  {/if}
  {#if conversation.detailsOpen}
    <div id="client-info" class="max-h-[50%] shrink-0 overflow-y-auto border-b bg-muted/20 px-4 py-3 text-caption">
      <p class="leading-relaxed text-muted-foreground">{view.detail}</p>
      <dl class="mt-2 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5">
        {#if canReadTranscript}<dt class="text-muted-foreground">Timeline</dt><dd>{feedState === "live" ? "Live timeline updates" : feedState === "connecting" ? "Connecting to live updates…" : "Live updates reconnecting"}</dd>{/if}
        <dt class="text-muted-foreground">Heartbeat</dt><dd title={exactTime(agent.heartbeat_at)}>{age(agent.heartbeat_at)} ago</dd>
        <dt class="text-muted-foreground">Host</dt><dd>{agent.username} on {agent.host ?? `host ${agent.host_id}`}</dd>
        <dt class="text-muted-foreground">Summary</dt><dd>{preview(agent, view.presence === "ended")}</dd>
        <dt class="text-muted-foreground">Last activity</dt><dd title={exactTime(agent.last_event_at ?? agent.started_at)}>{age(agent.last_event_at ?? agent.started_at)} ago</dd>
        <dt class="text-muted-foreground">Directory</dt><dd class="break-all font-mono">{agent.work.worktree_path ?? agent.cwd}</dd>
        {#if agent.work.task}<dt class="text-muted-foreground">Task</dt><dd class="whitespace-pre-wrap leading-relaxed">{agent.work.task}</dd>{/if}
        {#if agent.work.branch}<dt class="text-muted-foreground">Branch</dt><dd class="break-all font-mono">{agent.work.branch}{agent.work.target_branch ? ` → ${agent.work.target_branch}` : ""}</dd>{/if}
        {#if agent.work.address}<dt class="text-muted-foreground">Address</dt><dd class="break-all font-mono">{agent.work.address_alias ?? agent.work.address}</dd>{/if}
        {#if agent.work.declared_paths.length}<dt class="text-muted-foreground">Paths</dt><dd class="whitespace-pre-wrap break-all font-mono">{agent.work.declared_paths.join("\n")}</dd>{/if}
        <dt class="text-muted-foreground">Relay</dt><dd title={exactTime(agent.relay_heartbeat_at ?? null)}>{agent.relay_enabled === false ? "Relay disabled" : agent.relay_heartbeat_at ? `${age(agent.relay_heartbeat_at)} ago` : "Not reported"}</dd>
        <dt class="text-muted-foreground">Invocation</dt><dd>{agent.invocation_kind}</dd>
        <dt class="text-muted-foreground">Session</dt><dd class="flex items-center gap-1 font-mono"><span class="min-w-0 break-all">{agent.id}</span><CopyButton value={agent.id} variant="ghost" size="icon" class="h-7 w-7 shrink-0" aria-label="Copy session ID" toastMessage="Session ID copied" /></dd>
        <dt class="text-muted-foreground">Started</dt><dd>{exactTime(agent.started_at)}</dd>
      </dl>
      {#if agent.receiver}
        <div class="mt-3 border-t pt-2">
          <p class="font-medium">Reception: {agent.receiver.state}</p>
          <p class="text-muted-foreground">{agent.receiver.protocol} · Native session {agent.receiver.native_session_id} · last response {age(agent.receiver.heartbeat_at)} ago</p>
          {#if agent.receiver.failure}<p class="text-destructive">{agent.receiver.failure}</p>{/if}
          {#each agent.receiver.sources as proof}
            <p class="text-muted-foreground">{proof.source}: {proof.state} · transport health</p>
          {/each}
          {#if canManage && !agent.ended_at}<Button class="mt-2" variant="outline" size="sm" disabled={$reconnectReceiver.isPending || actionsUnavailable} onclick={() => $reconnectReceiver.mutate(agent.id, { onError: (error) => toast.error(error.message) })}>Reconnect receiver</Button>{/if}
        </div>
      {/if}
      {#if oninspect}<Button class="mt-3" variant="outline" size="sm" onclick={() => oninspect(agent.id)}>Connection details</Button>{/if}
      {#if !remoteControls && canManage && !agent.ended_at && !agent.read_only}
        <div class="mt-3 flex flex-wrap gap-2 border-t pt-3">{#if view.canSend && !agent.close}<Button variant="outline" size="sm" disabled={$cooperativeClose.isPending || actionsUnavailable} onclick={() => $cooperativeClose.mutate({ id: agent.id })}>Ask to close</Button>{/if}<Button variant="outline" size="sm" class="text-destructive" disabled={forcing || !enabled} onclick={() => onforceclose(agent)}>Force close</Button></div>
      {/if}
    </div>
  {/if}
  {#if !canReadTranscript}
    <div class="grid flex-1 place-content-center px-6 text-center"><h3 class="text-body-sm font-medium">Timeline hidden</h3><p class="mt-1 max-w-prose text-caption text-muted-foreground">Your account can view client status. Reading messages requires transcript access.</p></div>
  {:else}
    {#if $events.isError}<div role="status" class="flex items-center justify-between gap-2 border-b border-warning/20 bg-warning-muted px-4 py-1.5 text-caption"><span>{$events.data ? "Timeline refresh failed. Showing saved messages." : "Timeline could not be loaded."}</span><Button variant="ghost" size="sm" onclick={() => $events.refetch()} disabled={$events.isFetching}>Retry timeline</Button></div>{/if}
    {#if $events.isPending && !$events.data}<div class="flex-1 space-y-2 p-4" role="status" aria-label="Loading timeline">{#each Array(4) as _, i (i)}<Skeleton class="h-9 w-2/3 rounded-md {i % 2 ? 'ml-auto' : ''}" />{/each}</div>
    {:else if $events.data}{#key agent.id}<Timeline portal={timelineSource} {agent} onreply={remoteControls && !remoteLive ? undefined : cursor => { conversation.setReplyTarget(agent.id, cursor); composerInput?.focus(); }} />{/key}
    {:else}<div class="flex-1"></div>{/if}
    <AttentionCard {agent} {now} {timings} {onreply} busy={conversation.sending} readonly={!canManage || actionsUnavailable || (!!remoteControls && !remoteLive)} />
    {#if !remoteControls || remoteLive}{#if canManage}{#if retryingDraft}<p class="border-t bg-warning-muted px-4 py-1.5 text-caption text-muted-foreground">A previous send was not confirmed. Sending this draft again retries the same request.</p>{/if}{#if conversation.replyTargets[agent.id]}{@const original = timelineSource.timeline.find(e => e.cursor === conversation.replyTargets[agent.id])}<p class="px-4 py-1 text-caption">Replying to {original?.type === "user_message" ? "You" : agent.launch_name || "Agent"}<span class="block line-clamp-2 break-words">{original ? eventText(original) : "Earlier message"}</span> <button type="button" onclick={() => conversation.setReplyTarget(agent.id, undefined)}>Cancel</button></p>{/if}
      {#snippet attachmentPicker()}
        {#key agent.id}
          <ChatUploads session={agent.id} items={conversation.uploads[agent.id] ?? []}
            onitems={(id, items) => conversation.setUploads(id, items)} disabled={conversation.sending} />
        {/key}
      {/snippet}
      {#if agent.pending_prompt?.answer_mode === 'buttons'}
        <div class="grid justify-items-start gap-2 px-3 py-2">{@render attachmentPicker()}</div>
      {:else}
        <Composer attachments={attachmentPicker} hasAttachments={Boolean(conversation.uploads[agent.id]?.length)} {agent} {now} {timings} sending={conversation.sending} {draft} {disabledReason} ondraft={(text) => conversation.setDraft(agent.id, text)} onsend={submit} bind:input={composerInput} />
      {/if}{/if}{/if}
  {/if}
  {#if remoteControls}{@render remoteControls()}{/if}
</div>
