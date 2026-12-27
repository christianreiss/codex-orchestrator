<script lang="ts">
  /**
   * The turns of one Chatty conversation: what the operator said, and for each request one message of Chatty's
   * with its steps, changes, notices and answer. An archived conversation reads the same, only nothing in it can
   * be sent, retried or decided, and a change that was still open shows as closed.
   */
  import { fly } from "svelte/transition";
  import type { ChattyActive, ChattyEvent } from "#lib/api/chatty.ts";
  import { StatusDot } from "#lib/components/page/index.ts";
  import DaySeparator from "#lib/components/portal/DaySeparator.svelte";
  import MessageFrame from "#lib/components/portal/MessageFrame.svelte";
  import TimeSeparator from "#lib/components/portal/TimeSeparator.svelte";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { dayKey, dayLabel, TIME_GAP_MS } from "#lib/portal/grouping.ts";
  import { cn } from "#lib/utils/cn.ts";
  import { formatTime } from "#lib/utils/format.ts";
  import { motionMs } from "#lib/utils/motion.ts";
  import { latestAnswerId } from "./elements";
  import { cardStateOf, isLive, phaseOf, previewOf, retryText, timeline, turnMeta, turns, type TimelineItem } from "./presentation";
  import type { ProposalCards } from "./proposals.svelte";
  import ActivityRun from "./ActivityRun.svelte";
  import ChangeCard from "./ChangeCard.svelte";
  import ChattyMascot from "./ChattyMascot.svelte";
  import ChattyMessage from "./ChattyMessage.svelte";
  import { TONE_ICON } from "./tones";
  import RotateCcw from "@lucide/svelte/icons/rotate-ccw";
  import Undo2 from "@lucide/svelte/icons/undo-2";

  type CardDraft = { typed: string; note: string; declining: boolean };
  type Props = {
    events: ChattyEvent[];
    active: ChattyActive | null;
    canSend: boolean;
    clock: number;
    proposals: ProposalCards;
    readOnly?: boolean;
    /** What Chatty is doing while no step of the request shows it yet. */
    waiting?: string | null;
    /** Beside a page the conversation reads at the page's own size; on the full page and a phone it is a chat (16 px). */
    compact?: boolean;
    cardDrafts?: Record<string, CardDraft>;
    decisions?: Record<string, { busy?: boolean; error?: string }>;
    onSend?: (text: string) => void;
    onRetry?: (eventId: number) => void;
    onOther?: () => void;
    onDecide?: (id: string, approve: boolean, confirmText?: string, note?: string) => void;
    onNavigate: (event: MouseEvent, path: string) => void;
  };
  let {
    events, active, canSend, clock, proposals, readOnly = false, waiting = null, compact = false, cardDrafts = $bindable({}), decisions = {},
    onSend = () => {}, onRetry = () => {}, onOther = () => {}, onDecide = () => {}, onNavigate,
  }: Props = $props();

  const size = $derived(compact ? "text-body" : undefined);
  const live = $derived(readOnly ? null : active);
  const phase = $derived(phaseOf(live));
  const chatTurns = $derived(turns(timeline(events)));
  const latestAnswer = $derived(readOnly ? null : latestAnswerId(events));
  const sendable = $derived(canSend && !readOnly);
  /** Each turn with its time and what stands above it: a new day, or the time after a longer pause. */
  const rows = $derived.by(() => {
    let before = new Date().toISOString();
    return chatTurns.map((turn, index) => {
      const at = turn.type === "user" ? turn.item.event.createdAt : turnMeta(turn, events).createdAt;
      const day = dayKey(at) === dayKey(before) ? null : dayLabel(at);
      const pause = !day && index > 0 && Date.parse(at) - Date.parse(before) >= TIME_GAP_MS ? formatTime(at, { zone: false }) : null;
      before = at;
      return { turn, at, day, pause };
    });
  });
  const newest = $derived(chatTurns.at(-1));
  /** The request in progress already has its message; what comes next continues it. */
  const continuing = $derived(newest?.type === "chatty" && newest.runId === live?.id);
  const NOTICE = {
    muted: { icon: null, class: "text-muted-foreground" },
    warning: { icon: TONE_ICON.warning, class: "text-warning" },
    destructive: { icon: TONE_ICON.danger, class: "text-destructive" },
  } as const;
  /** A receipt whose change is no longer among the loaded messages. */
  const RECEIPT: Record<string, { icon: typeof TONE_ICON.success; class: string; text: string }> = {
    succeeded: { icon: TONE_ICON.success, class: "text-success", text: "A change was applied." },
    rejected: { icon: Undo2, class: "text-muted-foreground", text: "A change was not carried out." },
  };
  const changedIn = (items: TimelineItem[]) => items.some((i) => i.type === "action" && ["applied", "unknown"].includes(cardStateOf(i.event, i.results, live)));
</script>

{#each rows as { turn, at, day, pause } (turn.key)}
  <div in:fly={{ y: 6, duration: motionMs(180) }}>
    {#if day}<DaySeparator label={day} />{:else if pause}<TimeSeparator label={pause} />{/if}
    {#if turn.type === "user"}
      <MessageFrame id={`chatty-event-${turn.item.event.id}`} chat mine name="You" createdAt={at} class={size}><p class="whitespace-pre-wrap break-words">{turn.item.event.body.text}</p></MessageFrame>
    {:else}
      {@const changed = changedIn(turn.items)}
      <MessageFrame id={`chatty-${turn.key}`} chat name="Chatty" createdAt={at} class={size}>
        {#snippet lead()}{@render face(isLive(turn.runId, live))}{/snippet}
        <div class="space-y-3">
          {#each turn.items as item (item.key)}
            <div in:fly={{ y: 6, duration: motionMs(180) }}>
              {#if item.type === "message"}
                {@const event = item.event}
                <ChattyMessage {event} latest={event.id === latestAnswer} asking={!readOnly && event.kind === "question" && live?.id === event.runId && phase === "waiting_input"}
                  canSend={sendable} {clock} {proposals} {readOnly} retryable={!readOnly && !changed && !!retryText(events, event.id)}
                  {onSend} onRetry={() => onRetry(event.id)} {onOther} {onNavigate} />
              {:else if item.type === "activity"}
                <ActivityRun steps={item.steps} live={item === turn.items.at(-1) && isLive(item.runId, live)} {phase} />
              {:else if item.type === "action"}
                {@const body = item.event.body}
                {@const receipt = item.results.at(-1)}
                {@const decision = decisions[body.id ?? ""]}
                <ChangeCard domId={`chatty-action-${body.id}`} bind:draftInputs={cardDrafts[body.id ?? ""]} preview={previewOf(item.event)} cardState={cardStateOf(item.event, item.results, live)}
                  expiresAt={body.expires_at ?? null} now={clock} busy={!!decision?.busy} error={decision?.error ?? null}
                  summary={receipt?.body.summary ?? (receipt?.body.text ? [receipt.body.text] : [])} note={receipt?.body.note ?? null} receiptAt={receipt?.createdAt ?? null}
                  footnote="Runs with your permissions. Chatty records a receipt." technical={{ request: body.arguments ?? null, changed_fields: body.before ?? null }}
                  onConfirm={(text) => onDecide(body.id!, true, text)} onReject={(note) => onDecide(body.id!, false, "", note)} {onNavigate} />
              {:else if item.type === "result"}
                {@const body = item.event.body}
                {@const known = RECEIPT[body.status ?? ""] ?? { ...NOTICE.warning, text: body.text || "A change did not complete." }}
                {@render line(known.icon, known.class, (body.summary ?? []).join(" ") || known.text)}
              {:else}
                {@render line(NOTICE[item.tone].icon, NOTICE[item.tone].class, item.text)}
                {#if !readOnly && item.tone !== "muted" && !changed && turn === newest && retryText(events, item.event.id)}
                  <Button variant="outline" size="sm" class="mt-2" disabled={!canSend} onclick={() => onRetry(item.event.id)}><RotateCcw class="h-3.5 w-3.5" aria-hidden="true" />Try again</Button>
                {/if}
              {/if}
            </div>
          {/each}
          {#if waiting && continuing && turn === newest}{@render thinking(waiting)}{/if}
        </div>
      </MessageFrame>
    {/if}
  </div>
{/each}
{#if waiting && !continuing}
  <div class="mx-auto mt-6 grid w-full max-w-[75ch] items-center gap-x-3 text-body-lg @xl/chat:grid-cols-[2rem_minmax(0,1fr)]" in:fly={{ y: 6, duration: motionMs(180) }}>
    <span class="@max-xl/chat:hidden">{@render face(true)}</span>{@render thinking(waiting)}
  </div>
{/if}

{#snippet face(thinking: boolean)}<span class="grid h-8 w-8 place-items-center"><ChattyMascot size={28} {thinking} /></span>{/snippet}

{#snippet thinking(text: string)}<p class="flex items-center gap-2 text-body-sm text-muted-foreground"><span class="grid w-4 shrink-0 place-items-center"><StatusDot state="working" /></span>{text}</p>{/snippet}

{#snippet line(Icon: typeof TONE_ICON.success | null, tone: string, text: string)}
  <p class={cn("flex items-start gap-2 text-body-sm", tone)}>{#if Icon}<Icon class="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />{/if}<span class="min-w-0 break-words">{text}</span></p>
{/snippet}
