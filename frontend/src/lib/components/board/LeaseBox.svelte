<script lang="ts">
  /**
   * Who holds the card: the holder, since when, and the connection in words
   * ("Connected", "Disconnected · lapses 14:30", or the timer of a console
   * lease). A manager may take the lease over, naming a reason (it stays in the
   * card's history); the holder of a console lease may release it. A lapsing
   * lease is plain information, never a warning (C1).
   */
  import Timestamp from "#lib/components/page/Timestamp.svelte";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  import { formatTime } from "#lib/utils/format.ts";
  import { newRequestId, refusalSentence } from "./board-model";
  import { runBoardWrite, type LeaseView } from "#lib/api/board.ts";

  type Props = {
    slug: string;
    cardId: string;
    cardNumber: number;
    lease: LeaseView | null;
    me: string | null;
    canManage: boolean;
    nameOf: (id: string) => string;
    onChanged: () => void;
  };
  let { slug, cardId, cardNumber, lease, me, canManage, nameOf, onChanged }: Props = $props();

  const mine = $derived(lease !== null && me !== null && lease.holder_id === me);
  const connection = $derived.by(() => {
    if (!lease) return "";
    if (lease.connection_bound && lease.connected) return "Connected";
    if (lease.connection_bound) return `Disconnected · lapses ${formatTime(lease.expires_at)}`;
    return `Lapses ${formatTime(lease.expires_at)} unless renewed`;
  });

  let takeOpen = $state(false);
  let reason = $state("");
  let takeId = $state<string | null>(null);
  let busy = $state(false);
  let error = $state<string | null>(null);

  async function takeOver() {
    if (!lease || busy) return;
    if (!reason.trim()) { error = "Say why you take the card over; the reason stays in its history."; return; }
    takeId ??= newRequestId();
    busy = true;
    const result = await runBoardWrite("board_claim_takeover", { slug, card: cardId, observed_generation: lease.generation, mode: "take", reason: reason.trim() }, takeId);
    busy = false;
    if (result.ok) { takeOpen = false; reason = ""; takeId = null; error = null; onChanged(); return; }
    error = refusalSentence(result.error, nameOf) ?? result.message;
    if (!result.uncertain) takeId = null;
  }

  let releaseId = $state<string | null>(null);
  async function release() {
    if (!lease?.lease_id || busy) return;
    releaseId ??= newRequestId();
    busy = true;
    const result = await runBoardWrite("board_claim_release", { slug, card: cardId, lease: { lease_id: lease.lease_id, generation: lease.generation } }, releaseId);
    busy = false;
    if (result.ok) { releaseId = null; error = null; onChanged(); return; }
    error = result.message;
    if (!result.uncertain) releaseId = null;
  }
</script>

{#if lease}
  <dl class="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-3 gap-y-1 text-body-sm">
    <dt class="text-muted-foreground">Holder</dt>
    <dd class="break-words">{nameOf(lease.holder_id)}{#if lease.role} · {lease.role}{/if}</dd>
    <dt class="text-muted-foreground">Since</dt>
    <dd><Timestamp value={lease.acquired_at} /></dd>
    <dt class="text-muted-foreground">Connection</dt>
    <dd>{connection}</dd>
  </dl>
  <div class="mt-2 flex flex-wrap gap-2">
    {#if mine && lease.lease_id}<Button size="sm" variant="outline" disabled={busy} onclick={() => void release()}>Release</Button>{/if}
    {#if canManage && !mine}<Button size="sm" variant="outline" onclick={() => { takeOpen = true; error = null; }}>Take over…</Button>{/if}
  </div>
  {#if error && !takeOpen}<p role="alert" class="mt-2 text-body-sm text-destructive">{error}</p>{/if}
{:else}
  <p class="text-body-sm text-muted-foreground">Nobody holds this card.</p>
{/if}

<ConfirmDialog
  bind:open={takeOpen}
  title={`Take over card #${cardNumber}?`}
  description={lease ? `${nameOf(lease.holder_id)} loses the lease at once; their next change to the card is refused. You hold it until you release it or it lapses.` : undefined}
  confirmLabel="Take over card"
  busyLabel="Taking over…"
  {busy}
  {error}
  onConfirm={takeOver}
>
  <label for="takeover-reason" class="text-body-sm font-medium">Reason</label>
  <Textarea id="takeover-reason" rows={2} bind:value={reason} />
</ConfirmDialog>
