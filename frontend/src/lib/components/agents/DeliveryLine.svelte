<script lang="ts">
  import CheckIcon from "@lucide/svelte/icons/check";
  import CheckCheckIcon from "@lucide/svelte/icons/check-check";
  import ClockIcon from "@lucide/svelte/icons/clock";
  import XIcon from "@lucide/svelte/icons/x";
  import ReplyIcon from "@lucide/svelte/icons/reply";
  import UndoIcon from "@lucide/svelte/icons/undo-2";
  import ArrowRightIcon from "@lucide/svelte/icons/arrow-right";
  import { WarningIcon as AlertIcon } from "#lib/verdict/tone-icons.ts";
  import CircleDotIcon from "@lucide/svelte/icons/circle-dot";
  import { alwaysLabelled, withdrawable, type DeliveryStatus } from "#lib/agents/delivery.ts";
  import { look } from "#lib/agents/vocabulary.ts";
  import { deliveryWord, toneOf, TONE_CLASS } from "./conversation-gate";

  /**
   * The delivery of one own message (PLAN §1.1, Android §1.6): the newest own
   * message shows glyph and word; older ones only the glyph, with the word for
   * assistive technology; failed, expired, withdrawn and not sent always show
   * the word with its reason. Not a live region: the conversation announces
   * the newest state once, in its single polite region.
   */
  type Props = {
    delivery: DeliveryStatus;
    agentName: string;
    now: number;
    latest: boolean;
    /** Withdraw this message; resolves on success, rejects on refusal. */
    onwithdraw?: () => Promise<void>;
  };
  let { delivery, agentName, now, latest, onwithdraw }: Props = $props();

  const GLYPHS = { check: CheckIcon, double_check: CheckCheckIcon, double_check_filled: CheckCheckIcon, clock: ClockIcon, x: XIcon, reply: ReplyIcon, undo: UndoIcon, arrow: ArrowRightIcon, alert: AlertIcon, ring: CircleDotIcon } as const;

  let withdrawing = $state(false);
  let withdrawError = $state(false);
  async function withdraw() {
    if (!onwithdraw || withdrawing) return;
    withdrawing = true;
    withdrawError = false;
    try { await onwithdraw(); } catch { withdrawError = true; } finally { withdrawing = false; }
  }
  const word = $derived(deliveryWord(delivery, agentName, now));
  const showWord = $derived(latest || alwaysLabelled(delivery.kind));
  const lookup = $derived(look("delivery", delivery.kind));
  const toneClass = $derived(TONE_CLASS[toneOf(lookup?.tone)]);
  const Glyph = $derived(GLYPHS[(lookup?.glyph ?? "check") as keyof typeof GLYPHS] ?? CheckIcon);
</script>

<span class="inline-flex flex-wrap items-center gap-x-2 gap-y-1" data-delivery={delivery.kind}>
  <span class="inline-flex items-center gap-1 font-medium {toneClass}">
    <Glyph class="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
    {#if showWord}<span>{word}</span>{:else}<span class="sr-only">{word}</span>{/if}
  </span>
  {#if withdrawable(delivery.kind) && onwithdraw}
    <button type="button" class="min-h-8 underline-offset-4 hover:underline disabled:opacity-60 pointer-coarse:min-h-11" disabled={withdrawing} onclick={withdraw}>{withdrawing ? "Withdrawing…" : "Withdraw"}</button>
  {/if}
  {#if withdrawError}<span class="text-destructive">Couldn't withdraw · it may already be on its way</span>{/if}
</span>
