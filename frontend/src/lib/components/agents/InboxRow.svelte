<script lang="ts">
  /**
   * One row of the Agents list, for an agent or a room. The open control is a button that holds the whole
   * visible text, so the row has one accessible name and says its state once; the answers to a question
   * are sibling buttons under it, never nested (INT-1). The list renders the `<li>` around it.
   */
  import EngineAvatar from "#lib/components/portal/EngineAvatar.svelte";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { listTime } from "#lib/portal/grouping.ts";
  import type { AgentNeed, AgentRow, InlineChoice, RoomRow } from "#lib/agents/inbox.ts";
  import { term } from "#lib/agents/vocabulary.ts";
  import { cn } from "#lib/utils/cn.ts";
  import RoomIcon from "./rooms/RoomIcon.svelte";
  import { agentName } from "./session-text";
  import { elapsed, hostShort, lastMessage, MARK, questionWords, roomLastEvent, roomSummary } from "./inbox-text";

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
    controls?: string;
    /** Avatars only (the folded list): the row text stays for assistive technology and as the tooltip. */
    rail?: boolean;
    onopen: () => void;
    onanswer?: (choice: InlineChoice) => void;
  };
  let { entry, need = null, now, selected = false, reveal = true, canReply = false, answer = null, busy = false, controls, rail = false, onopen, onanswer }: Props = $props();

  const agent = $derived(entry.type === "agent" ? entry.agent : null);
  const room = $derived(entry.type === "room" ? entry.room : null);
  const name = $derived(agent ? agentName(agent) : room?.title || "Untitled room");
  const state = $derived(entry.type === "agent" ? entry.state : null);
  const stateWord = $derived(state ? term("agent_state", state) ?? "" : "");
  const gone = $derived(state === "offline" || state === "ended");
  /** A running turn says how long it runs where the other rows say when they last spoke. */
  const running = $derived(entry.type === "agent" && !need && state === "working" && entry.workingSince !== null ? elapsed(now - entry.workingSince) : "");
  const time = $derived(listTime(entry.lastActivity === null ? null : new Date(entry.lastActivity).toISOString(), new Date(now)));

  const LONG_QUESTION = 200;
  const needWord = $derived(need ? term("needs_kind", need.plan ? "plan" : need.kind) ?? "Needs attention" : "");
  // The open conversation answers above its composer; its row does not repeat the choices.
  const answerable = $derived(Boolean(need && reveal && canReply && !selected && need.canAnswer && need.choices.length && agent?.pending_prompt?.id === need.needs.prompt_id));
  /** Choices stand under the whole question, never under a cut one; a long question is answered in the conversation. */
  const question = $derived(answerable ? questionWords(agent?.pending_prompt?.question ?? "") : "");
  const longQuestion = $derived(question.length > LONG_QUESTION);
  const choices = $derived(answerable && question && !longQuestion ? need!.choices : []);
  const needText = $derived(choices.length ? question : need && reveal && need.summary ? questionWords(need.summary) : "");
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
  /** What a folded row cannot say with its avatar: a failed send, then something new. */
  const railDot = $derived(!rail ? "" : notSent ? "bg-destructive" : sendIssue ? "bg-attention-mark" : unread > 0 ? "bg-primary" : "");
  const tooltip = $derived(rail ? [name, agent?.host ? hostShort(agent.host) : "", need ? needWord : [stateWord, running].filter(Boolean).join(" ")].filter(Boolean).join(" · ") : undefined);
</script>

<div class={cn("rounded-lg transition-colors duration-operator", selected ? "bg-accent" : "hover:bg-muted")}>
  <button
    type="button"
    id={agent ? `client-${agent.id}` : `room-${room?.id}`}
    class={cn("relative flex w-full rounded-lg text-left outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring", rail ? "flex-col items-center gap-1 px-0.5 py-2" : "min-h-14 items-center gap-3 px-3 py-2")}
    title={tooltip}
    aria-current={selected ? "true" : undefined}
    aria-controls={controls}
    onclick={onopen}
  >
    {#if agent}
      <span class={cn("inline-grid shrink-0", !rail && "self-start")} data-agent-state={state}><EngineAvatar size="sm" engine={agent.engine} presence={gone ? "offline" : "listening"} mark={need ? "attention" : MARK[state ?? ""] ?? null} logo /></span>
    {:else if room}
      <RoomIcon {room} class={rail ? undefined : "self-start"} />
    {/if}
    <!-- Avatars alone look alike (one engine, many agents): the folded row still says who it is. -->
    {#if rail}<span class="block w-full truncate text-center text-caption text-muted-foreground" aria-hidden="true" data-rail-name>{name}</span>{/if}
    {#if railDot}<span class={cn("absolute right-2 top-1 h-2.5 w-2.5 rounded-full border-2 border-background", railDot)} data-rail-dot aria-hidden="true"></span>{/if}
    <span class={rail ? "sr-only" : "min-w-0 flex-1"}>
      <!-- With large text the time moves under the name before the name is cut to a letter. -->
      <span class="flex flex-wrap items-baseline gap-x-2">
        <span class={cn("min-w-[min(6rem,100%)] flex-1 truncate text-body", unread > 0 ? "font-semibold" : "font-medium", gone && "text-muted-foreground")} title={name}>{name}{#if agent?.host}<span class="sr-only">{" · "}</span><span class="ml-1.5 text-body-sm font-normal text-muted-foreground">{hostShort(agent.host)}</span>{/if}</span>
        <span class="ml-auto shrink-0 text-caption font-normal tabular-nums text-muted-foreground" aria-hidden={running ? "true" : undefined}>{running || time}</span>
      </span>
      <span class="flex items-start gap-2">
        <span class={cn("block min-w-0 flex-1 text-body-sm", choices.length ? "whitespace-normal break-words" : need ? "line-clamp-3 break-words" : "truncate", "text-muted-foreground")}>
          {#if need}
            <!-- The state word too: visibly unless it is Ready, always for assistive technology. -->
            {#if stateWord}<span class={state === "ready" ? "sr-only" : ""}>{stateWord}{" · "}</span>{/if}<span class="font-medium text-warning">{needWord}</span>{#if needText}<span class="text-foreground">{": "}{needText}</span>{/if}
          {:else if room && entry.type === "room"}
            {roomSummary(room, entry.online, entry.members, entry.working)}{#if roomLastEvent(room)}{" · "}{roomLastEvent(room)}{/if}
          {:else if entry.type === "agent" && state === "ended" && entry.daemon?.continuable}
            {stateWord}{" · "}<span class="font-medium text-foreground">{term("marker", "continue")}</span>{" on "}{hostShort(entry.daemon.host?.fqdn ?? agent?.host)}
          {:else if entry.type === "agent" && entry.openQuestion}
            <!-- Quiet: the server refuses an answer now, and the question rejoins Needs you when the agent returns (C1, AGENTS-11). -->
            <span class="font-medium">{term("marker", "open_question", gone ? { length: "long", values: { agent: name } } : {})}</span>{" · "}{stateWord}{#if running}<span class="sr-only">{" "}{running}</span>{/if}
          {:else if state === "ready"}
            {#if lastYou || preview}<span class="sr-only">{`${stateWord} · `}</span>{/if}{#if lastYou}{`You · ${lastYou}`}{:else}{preview || stateWord}{/if}
          {:else}
            <span class={cn(state === "working" && "font-medium text-primary")}>{stateWord}{#if running}<span class="sr-only">{" "}{running}</span>{/if}</span>{#if lastYou}{` · You · ${lastYou}`}{:else if preview}{` · ${preview}`}{/if}
          {/if}
        </span>
        {#if unread > 0 && agent}<span class="mt-1.5 h-2 w-2 shrink-0 rounded-full bg-primary" data-unread><span class="sr-only">{" · new reply"}</span></span>
        {:else if unread > 0}<span class="mt-px grid h-[1.125rem] min-w-[1.125rem] shrink-0 place-items-center rounded-full bg-primary px-1 text-caption font-semibold leading-none tabular-nums text-primary-foreground"><span>{unread > 99 ? "99+" : unread}<span class="sr-only">{" unread"}</span></span></span>{/if}
      </span>
      {#if sendIssue}
        <span class={cn("block truncate text-body-sm font-medium", notSent ? "text-destructive" : "text-warning")} data-send-issue={sendIssue}>{term("marker", sendIssue, { length: "long" })}</span>
      {/if}
    </span>
  </button>
  {#if !rail && need && (choices.length || blockedAnswer || answer || longQuestion)}
    <div class="pb-2.5 pl-[min(3.75rem,18%)] pr-3 text-body-sm">
      {#if answer?.state === "sending"}
        <p role="status" class="text-muted-foreground">Sending answer…</p>
      {:else}
        {#if choices.length}
          <div class="flex flex-wrap gap-1.5" role="group" aria-label={`Answer ${name}`}>
            {#each choices as choice (choice.value)}
              <Button variant="outline" size="sm" class="min-h-9 text-left pointer-coarse:min-h-11" disabled={busy} onclick={() => onanswer?.(choice)}>{choice.label}</Button>
            {/each}
          </div>
        {:else if blockedAnswer}
          <p class="text-muted-foreground">{state === "busy" && agent?.pending_prompt?.answer_mode !== "buttons" ? "Open the conversation to type an answer" : `Answer when ${name} is ready`}</p>
        {:else if longQuestion}
          <p class="text-muted-foreground">Open the conversation to read the whole question and answer</p>
        {/if}
        {#if answer?.state === "failed"}<p role="alert" class="mt-1.5 text-destructive">{answer.message}</p>{/if}
      {/if}
    </div>
  {/if}
</div>
