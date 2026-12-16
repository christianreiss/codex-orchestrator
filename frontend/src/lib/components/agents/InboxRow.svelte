<script lang="ts">
  /**
   * One row of the Agents list, for an agent or a room (PLAN §1.1). The open
   * control is a button holding the whole visible row text, so the row has
   * one accessible name and speaks its state once; inline answers are sibling
   * buttons, never nested in it (INT-1).
   */
  import HashIcon from "@lucide/svelte/icons/hash";
  import UsersIcon from "@lucide/svelte/icons/users";
  import MessagesSquareIcon from "@lucide/svelte/icons/messages-square";
  import EngineAvatar from "#lib/components/portal/EngineAvatar.svelte";
  import { listTime } from "#lib/portal/grouping.ts";
  import { agentName } from "./session-text";
  import { elapsed, hostShort, lastMessage, roomLastEvent, roomSummary } from "./inbox-text";
  import type { AgentNeed, AgentRow, InlineChoice, RoomRow } from "#lib/agents/inbox.ts";
  import { term } from "#lib/agents/vocabulary.ts";

  type Answer = { state: "sending" } | { state: "failed"; message: string } | null;
  type Props = {
    entry: AgentRow | RoomRow;
    /** The Needs-you reason when this row stands in Needs you. */
    need?: AgentNeed | null;
    now: number;
    selected?: boolean;
    /** The viewer may read transcript text (summaries, previews). */
    reveal?: boolean;
    /** The viewer may answer from the list now (permissions and the conversation's send gate). */
    canReply?: boolean;
    answer?: Answer;
    /** Another send is in flight: the choices wait for it. */
    busy?: boolean;
    /** DOM id of the open control; defaults to `client-<id>` / `room-<id>`. */
    id?: string;
    controls?: string;
    /** Icons only (the folded list): the row text stays for assistive technology and as the tooltip. */
    rail?: boolean;
    onopen: () => void;
    onanswer?: (choice: InlineChoice) => void;
  };
  let { entry, need = null, now, selected = false, reveal = true, canReply = false, answer = null, busy = false, id, controls, rail = false, onopen, onanswer }: Props = $props();

  const agent = $derived(entry.type === "agent" ? entry.agent : null);
  const room = $derived(entry.type === "room" ? entry.room : null);
  const name = $derived(agent ? agentName(agent) : room?.title || "Untitled room");
  const controlId = $derived(id ?? (agent ? `client-${agent.id}` : `room-${room?.id}`));
  const time = $derived(listTime(entry.lastActivity === null ? null : new Date(entry.lastActivity).toISOString(), new Date(now)));
  const state = $derived(entry.type === "agent" ? entry.state : null);
  const stateWord = $derived(state ? term("agent_state", state) ?? "" : "");
  const working = $derived(entry.type === "agent" && state === "working" && entry.workingSince !== null ? `${stateWord} ${elapsed(now - entry.workingSince)}` : stateWord);
  const dim = $derived(state === "offline" || state === "ended");
  const LONG_QUESTION = 280;
  /** Needs-you text: the kind word, then the server summary when the viewer may read it. */
  const needWord = $derived(need ? term("needs_kind", need.plan ? "plan" : need.kind) ?? "Needs attention" : "");
  // The open conversation answers in its own decision bar; its row does not repeat the choices.
  const answerable = $derived(Boolean(need && reveal && canReply && !selected && need.canAnswer && need.choices.length && agent?.pending_prompt?.id === need.needs.prompt_id));
  /** Inline choices sit under the whole question, never under a cut one; a long question is answered in the conversation. */
  const question = $derived(answerable ? (agent?.pending_prompt?.question ?? "").replace(/\s+/gu, " ").trim() : "");
  const longQuestion = $derived(question.length > LONG_QUESTION);
  const choices = $derived(answerable && question && !longQuestion ? need!.choices : []);
  const needText = $derived(choices.length ? question : need && reveal && need.summary ? need.summary : "");
  const blockedAnswer = $derived(need?.kind === "question" && reveal && !selected && need.choices.length > 0 && !need.canAnswer);
  const preview = $derived(agent && reveal ? lastMessage(agent) : "");
  const lastYou = $derived.by(() => {
    const message = agent?.last_operator_message;
    if (!message?.delivery) return "";
    const previewAt = agent?.preview?.created_at ? Date.parse(agent.preview.created_at) : -Infinity;
    return Date.parse(message.created_at) >= previewAt ? term("delivery", message.delivery.state) ?? "" : "";
  });
  const unread = $derived(entry.unread);
  /** This browser's last send to the agent did not go through: a line on its own row, never a Needs-you item (AGENTS-07). */
  const sendIssue = $derived(entry.type === "agent" ? entry.sendIssue ?? null : null);
  const notSent = $derived(sendIssue === "not_sent");
  /** The one dot of a folded row, worst first; its words are in the row text. */
  const railDot = $derived(!rail ? "" : notSent ? "bg-destructive" : need || sendIssue ? "bg-warning" : unread > 0 ? "bg-primary" : "");
  const tooltip = $derived(rail ? [name, agent?.host ? hostShort(agent.host) : "", need ? needWord : working].filter(Boolean).join(" · ") : undefined);
  const ring = $derived(({
    working: "ring-2 ring-primary ring-offset-2 ring-offset-card motion-safe:animate-pulse",
    // Busy resolves itself (held messages go out when the turn ends): muted, not warning (C1, AGENTS-10).
    busy: "ring-2 ring-muted-foreground/40 ring-offset-2 ring-offset-card",
    paused: "ring-1 ring-border ring-offset-2 ring-offset-card",
    offline: "ring-1 ring-muted-foreground/50 ring-offset-2 ring-offset-card",
  } as Record<string, string>)[state ?? ""] ?? "");
</script>

<li class="list-none">
  <div class="rounded-md transition-colors {selected ? 'bg-primary/15' : need ? 'bg-warning-muted/60 hover:bg-warning-muted' : notSent ? 'bg-destructive/5 hover:bg-destructive/10' : 'hover:bg-muted/70'}">
    <button
      type="button"
      id={controlId}
      class="relative flex min-h-12 w-full rounded-md py-2 text-left focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring {rail ? 'flex-col items-center justify-center gap-1 px-0.5' : 'items-start gap-3 px-3'}"
      title={tooltip}
      aria-current={selected ? "true" : undefined}
      aria-controls={controls}
      onclick={onopen}
    >
      {#if agent}
        <span class="relative mt-0.5 inline-grid shrink-0" data-agent-state={state}>
          <EngineAvatar size="sm" engine={agent.engine} presence={dim ? "offline" : "listening"} logo />
          {#if ring}<span class="pointer-events-none absolute inset-0 rounded-full {ring}" aria-hidden="true"></span>{/if}
          {#if state === "ready"}<span class="absolute -bottom-0.5 -right-0.5 h-3 w-3 rounded-full border-2 border-card bg-success" aria-hidden="true"></span>
          {:else if state === "sleeping"}<span class="absolute -bottom-0.5 -right-0.5 h-3 w-3 rounded-full border-2 border-muted-foreground bg-card" aria-hidden="true"></span>{/if}
        </span>
      {:else if room}
        <span class="mt-0.5 grid h-9 w-9 shrink-0 place-content-center rounded-md border bg-background" aria-hidden="true">{#if room.kind === "conference"}<MessagesSquareIcon class="h-4 w-4" />{:else if room.kind === "group"}<UsersIcon class="h-4 w-4" />{:else}<HashIcon class="h-4 w-4" />{/if}</span>
      {/if}
      <!-- Avatars alone look alike (one engine, many agents): the folded row still says who it is. -->
      {#if rail}<span class="block w-full truncate text-center text-caption text-muted-foreground" aria-hidden="true" data-rail-name>{name}</span>{/if}
      {#if railDot}<span class="absolute right-2 top-1 h-2.5 w-2.5 rounded-full border border-card {railDot}" data-rail-dot aria-hidden="true"></span>{/if}
      <span class={rail ? "sr-only" : "min-w-0 flex-1"}>
        <!-- With large text the time moves under the name before the name is cut to a letter. -->
        <span class="flex flex-wrap items-baseline gap-x-2">
          <span class="min-w-[min(6rem,100%)] flex-1 truncate text-body-sm font-semibold {dim ? 'text-muted-foreground' : ''}" title={name}>{name}{#if agent?.host}<span class="font-normal text-muted-foreground">{" · "}{hostShort(agent.host)}</span>{/if}</span>
          <span class="ml-auto shrink-0 text-caption text-muted-foreground">{time}</span>
          {#if unread > 0 && agent}<span class="h-2.5 w-2.5 shrink-0 self-center rounded-full bg-primary" data-unread><span class="sr-only">{" · new reply"}</span></span>
          {:else if unread > 0}<span class="grid h-5 min-w-5 shrink-0 place-items-center rounded-full bg-primary px-1.5 text-caption font-semibold text-primary-foreground">{unread > 99 ? "99+" : unread}<span class="sr-only">{" unread"}</span></span>{/if}
        </span>
        <span class="mt-0.5 block text-caption {choices.length ? 'whitespace-normal break-words' : 'truncate'} {need ? 'text-warning-muted-foreground' : 'text-muted-foreground'}">
          <!-- Needs-you rows say the state word too: visibly unless it is Ready, always for assistive tech. -->
          {#if need}
            {#if stateWord}<span class={state === "ready" ? "sr-only" : ""}>{`${working} · `}</span>{/if}<span class="font-medium">{needWord}</span>{#if needText}{": "}{needText}{/if}
          {:else if room && entry.type === "room"}
            {roomSummary(room, entry.online, entry.members, entry.working)}{#if roomLastEvent(room)}{" · "}{roomLastEvent(room)}{/if}
          {:else if entry.type === "agent" && state === "ended" && entry.daemon?.continuable}
            {stateWord}{" · "}<span class="font-medium text-foreground">{term("marker", "continue")}</span>{" on "}{hostShort(entry.daemon.host?.fqdn ?? agent?.host)}
          {:else if entry.type === "agent" && entry.openQuestion}
            <!-- Muted: the server refuses an answer now, and the question rejoins Needs you when the agent returns (C1, AGENTS-11). -->
            <!-- "answer when <agent> returns" only where it has gone (Offline, Ended); a row that still works or sleeps says the short marker. -->
            <span class="font-medium">{term("marker", "open_question", dim ? { length: "long", values: { agent: name } } : {})}</span>{" · "}{working}
          {:else if state === "ready"}
            {#if lastYou || preview}<span class="sr-only">{`${stateWord} · `}</span>{/if}{#if lastYou}{`You · ${lastYou}`}{:else}{preview || stateWord}{/if}
          {:else}
            <span class="{state === 'working' ? 'font-medium text-primary' : ''}">{working}</span>{#if lastYou}{` · You · ${lastYou}`}{:else if preview}{` · ${preview}`}{/if}
          {/if}
        </span>
        {#if sendIssue}
          <span class="mt-0.5 block truncate text-caption font-medium {notSent ? 'text-destructive' : 'text-warning-muted-foreground'}" data-send-issue={sendIssue}>{term("marker", sendIssue, { length: "long" })}</span>
        {/if}
      </span>
    </button>
    {#if !rail && need && (choices.length || blockedAnswer || answer || longQuestion)}
      <div class="flex flex-wrap items-center gap-2 px-3 pb-2">
        {#if answer?.state === "sending"}
          <p role="status" class="text-caption text-muted-foreground">Sending answer…</p>
        {:else}
          {#if choices.length}
            <div class="flex flex-wrap gap-2" role="group" aria-label={`Answer ${name}`}>
              {#each choices as choice (choice.value)}
                <button type="button" disabled={busy} class="min-h-9 rounded-md border border-input bg-card px-3 text-body-sm font-medium hover:bg-muted focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60 pointer-coarse:min-h-11" onclick={() => onanswer?.(choice)}>{choice.label}</button>
              {/each}
            </div>
          {:else if blockedAnswer}
            <p class="text-caption text-muted-foreground">{state === "busy" && agent?.pending_prompt?.answer_mode !== "buttons" ? "Open the conversation to type an answer" : `Answer when ${name} is ready`}</p>
          {:else if longQuestion}
            <p class="text-caption text-muted-foreground">Open the conversation to read the whole question and answer</p>
          {/if}
          {#if answer?.state === "failed"}<p role="alert" class="w-full text-caption text-destructive">{answer.message}</p>{/if}
        {/if}
      </div>
    {/if}
  </div>
</li>
