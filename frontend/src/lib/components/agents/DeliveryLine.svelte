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
   * How far one own message got: the newest says it in words, older ones by their sign (the word is there for
   * assistive technology), failures always with their reason. Not a live region: the conversation announces
   * the newest state once.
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

<span class="inline-flex min-w-0 flex-wrap items-center justify-end gap-x-2 text-right" data-delivery={delivery.kind}>
  <!-- In words the sign belongs to the text, so it stays with the first word when the line wraps. -->
  {#if showWord}<span class="min-w-0 text-balance break-words {toneClass}"><Glyph class="mr-1 inline-block h-3.5 w-3.5 align-[-0.15em]" aria-hidden="true" />{word}</span>
  {:else}<span class={toneClass}><Glyph class="h-3.5 w-3.5" aria-hidden="true" /><span class="sr-only">{word}</span></span>{/if}
  {#if withdrawable(delivery.kind) && onwithdraw}
    <button type="button" class="link min-h-6 disabled:opacity-60" disabled={withdrawing} onclick={withdraw}>{withdrawing ? "Withdrawing…" : "Withdraw"}</button>
  {/if}
  {#if withdrawError}<span class="text-destructive">Couldn't withdraw · it may already be on its way</span>{/if}
</span>
