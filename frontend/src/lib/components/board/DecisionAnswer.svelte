<script lang="ts">
  /**
   * A point somebody left for you to decide under an answer. It is sent with the revisions that were
   * read, so a point that changed meanwhile is refused instead of decided blind.
   */
  import { tick } from "svelte";
  import { useQueryClient } from "@tanstack/svelte-query";
  import { DraftGuard, StatusDot } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { Label } from "#lib/components/ui/label/index.ts";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  import { boardKeys, runBoardWrite } from "#lib/api/board.ts";
  import { newRequestId } from "./board-model.ts";

  type Props = { messageId: string; pointId: string; summary: string; messageRevision: number; handlingRevision: number };
  let { messageId, pointId, summary, messageRevision, handlingRevision }: Props = $props();

  const qc = useQueryClient();
  let open = $state(false);
  let answer = $state("");
  let busy = $state(false);
  let error = $state<string | null>(null);
  let requestId: string | null = null;
  const id = $derived(`decision-${messageId}-${pointId}`);

  async function start() {
    open = true;
    await tick();
    document.getElementById(id)?.focus();
  }
  async function send(event: SubmitEvent) {
    event.preventDefault();
    if (busy || !answer.trim()) return;
    requestId ??= newRequestId();
    busy = true;
    const result = await runBoardWrite("inbox_answer_decision", { message_id: messageId, point_id: pointId, answer: answer.trim(), expected_message_revision: messageRevision, expected_handling_revision: handlingRevision }, requestId);
    busy = false;
    if (result.ok) {
      open = false;
      answer = "";
      requestId = null;
      error = null;
      void qc.invalidateQueries({ queryKey: ["board-inbox"] });
      void qc.invalidateQueries({ queryKey: boardKeys.all });
      return;
    }
    error = result.message + (result.uncertain ? " Try again: the decision is not sent twice." : "");
    if (!result.uncertain) requestId = null;
  }
</script>

<DraftGuard dirty={open && answer.trim() !== ""} />
<form class="space-y-2" onsubmit={send} novalidate>
  <p class="flex items-baseline gap-2 text-body"><StatusDot state="attention" /><span class="min-w-0"><span class="font-medium">To decide:</span> {summary}</span></p>
  {#if open}
    <Label for={id}>Your decision</Label>
    <Textarea {id} rows={2} bind:value={answer} disabled={busy} aria-describedby={error ? `${id}-error` : undefined} />
    {#if error}<p id="{id}-error" role="alert" class="text-body-sm text-destructive">{error}</p>{/if}
    <div class="flex flex-wrap gap-2">
      <Button size="sm" type="submit" disabled={busy || !answer.trim()}>{busy ? "Sending…" : "Send decision"}</Button>
      <Button size="sm" variant="ghost" type="button" disabled={busy} onclick={() => (open = false)}>Cancel</Button>
    </div>
  {:else}<Button size="sm" variant="outline" type="button" onclick={() => void start()}>Decide</Button>{/if}
</form>
