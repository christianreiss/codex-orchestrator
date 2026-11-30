<script lang="ts">
  import CheckIcon from "@lucide/svelte/icons/check";
  import CheckCheckIcon from "@lucide/svelte/icons/check-check";
  import ClockIcon from "@lucide/svelte/icons/clock";
  import XIcon from "@lucide/svelte/icons/x";
  import ReplyIcon from "@lucide/svelte/icons/reply";
  import UndoIcon from "@lucide/svelte/icons/undo-2";
  import LoaderIcon from "@lucide/svelte/icons/loader-circle";
  import type { OwnDelivery } from "./conversation-view";

  /**
   * The delivery of one own message (PLAN §1.1, Android §1.6): the newest own
   * message shows glyph and word; older ones only the glyph, with the word for
   * assistive technology; failed, expired, withdrawn and not sent always show
   * the word. Not a live region: the conversation announces the newest state
   * once, in its single polite region.
   */
  type Props = {
    delivery: OwnDelivery;
    latest: boolean;
    /** Withdraw this message; resolves on success, rejects with the reason. */
    onwithdraw?: () => Promise<void>;
  };
  let { delivery, latest, onwithdraw }: Props = $props();

  let withdrawing = $state(false);
  let withdrawError = $state(false);
  async function withdraw() {
    if (!onwithdraw || withdrawing) return;
    withdrawing = true;
    withdrawError = false;
    try { await onwithdraw(); } catch { withdrawError = true; } finally { withdrawing = false; }
  }
  const showWord = $derived(latest || delivery.alwaysLabelled);
  const toneClass = $derived({ muted: "text-muted-foreground", primary: "text-primary", success: "text-success", warning: "text-warning-muted-foreground", destructive: "text-destructive" }[delivery.tone]);
  const glyph = $derived(
    ["failed", "canceled", "expired", "not_sent"].includes(delivery.kind) ? XIcon
      : delivery.kind === "withdrawn" ? UndoIcon
        : delivery.kind === "replied" ? ReplyIcon
          : ["delivered", "read", "working", "processing"].includes(delivery.kind) ? CheckCheckIcon
            : delivery.kind === "sending" || delivery.kind === "delivering" ? LoaderIcon
              : ["waiting", "retrying"].includes(delivery.kind) ? ClockIcon
                : CheckIcon,
  );
</script>

<span class="inline-flex flex-wrap items-center gap-x-2 gap-y-1" data-delivery={delivery.kind}>
  <span class="inline-flex items-center gap-1 font-medium {toneClass}">
    {#if glyph}{@const Glyph = glyph}<Glyph class="h-3.5 w-3.5 shrink-0 {delivery.kind === 'sending' || delivery.kind === 'delivering' ? 'animate-spin motion-reduce:animate-none' : ''}" aria-hidden="true" />{/if}
    {#if showWord}<span>{delivery.word}</span>{:else}<span class="sr-only">{delivery.word}</span>{/if}
  </span>
  {#if delivery.withdrawable && onwithdraw}
    <button type="button" class="min-h-8 underline-offset-4 hover:underline disabled:opacity-60 pointer-coarse:min-h-11" disabled={withdrawing} onclick={withdraw}>{withdrawing ? "Withdrawing…" : "Withdraw"}</button>
  {/if}
  {#if withdrawError}<span class="text-destructive">Couldn't withdraw · it may already be on its way</span>{/if}
</span>
