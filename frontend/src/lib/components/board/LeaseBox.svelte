<script lang="ts">
  /**
   * Who holds the card and since when. How the lease ends is said only while its holder is away or it
   * lives by its timer: plain information, never a warning (C1). A manager may take it over with a
   * reason, which stays in the card's history; whoever holds a console lease may release it.
   */
  import { Timestamp } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import FormField from "#lib/components/ui/form-field/FormField.svelte";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  import { runBoardWrite, type BoardMember, type LeaseView } from "#lib/api/board.ts";
  import { formatDateTime, formatTime } from "#lib/utils/format.ts";
  import BoardPerson from "./BoardPerson.svelte";
  import { newRequestId, refusalSentence } from "./board-model.ts";

  type Props = {
    slug: string;
    cardId: string;
    cardNumber: number;
    lease: LeaseView | null;
    members: readonly BoardMember[] | undefined;
    me: string | null;
    canManage: boolean;
    nameOf: (id: string) => string;
    onChanged: () => void;
  };
  let { slug, cardId, cardNumber, lease, members, me, canManage, nameOf, onChanged }: Props = $props();

  const mine = $derived(lease !== null && me !== null && lease.holder_id === me);
  const ends = $derived(!lease || (lease.connection_bound && lease.connected) ? null : `${lease.connection_bound ? "Disconnected, hold ends" : "Hold ends"} ${formatTime(lease.expires_at, { zone: false })}`);

  let takeOpen = $state(false);
  let reason = $state("");
  let takeId: string | null = null;
  let releaseId: string | null = null;
  let busy = $state(false);
  let error = $state<string | null>(null);

  async function takeOver() {
    if (!lease || busy) return;
    if (!reason.trim()) { error = "Say why; the reason stays in the card's history."; return; }
    takeId ??= newRequestId();
    busy = true;
    const result = await runBoardWrite("board_claim_takeover", { slug, card: cardId, observed_generation: lease.generation, mode: "take", reason: reason.trim() }, takeId);
    busy = false;
    if (result.ok) { takeOpen = false; reason = ""; takeId = null; error = null; onChanged(); return; }
    error = refusalSentence(result.error, nameOf) ?? result.message;
    if (!result.uncertain) takeId = null;
  }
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
  <span class="flex min-w-0 items-center gap-1.5"><BoardPerson id={lease.holder_id} {members} class="h-5 w-5 [&_svg]:h-3 [&_svg]:w-3" /><span class="min-w-0 break-words">{nameOf(lease.holder_id)}{#if lease.role}{" · "}{lease.role}{/if}</span></span>
  <span class="block text-muted-foreground">since <Timestamp value={lease.acquired_at} compact />{#if ends}<span class="block" title={formatDateTime(lease.expires_at)}>{ends}</span>{/if}</span>
  {#if mine && lease.lease_id}<Button variant="link" size="sm" class="h-auto min-h-0 p-0" disabled={busy} onclick={() => void release()}>Release</Button>
  {:else if canManage && !mine}<Button variant="link" size="sm" class="h-auto min-h-0 p-0" onclick={() => { takeOpen = true; error = null; }}>Take over…</Button>{/if}
  {#if error && !takeOpen}<span role="alert" class="block text-destructive">{error}</span>{/if}
{:else}Nobody{/if}

<ConfirmDialog
  bind:open={takeOpen}
  title={`Take over card #${cardNumber}?`}
  description={lease ? `${nameOf(lease.holder_id)} loses it at once, and their next change to the card is refused.` : undefined}
  confirmLabel="Take over card"
  busyLabel="Taking over…"
  {busy}
  {error}
  onConfirm={takeOver}
>
  <FormField id="takeover-reason" label="Reason">
    {#snippet children()}<Textarea id="takeover-reason" rows={2} bind:value={reason} />{/snippet}
  </FormField>
</ConfirmDialog>
