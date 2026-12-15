<script lang="ts">
  /**
   * Answer a decision point assigned to you under someone's answer
   * (`inbox_answer_decision`), sent with the answer and handling revisions read,
   * so a point that changed meanwhile is refused instead of decided blind.
   */
  import { useQueryClient } from "@tanstack/svelte-query";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  import { newRequestId } from "./board-model";
  import { boardKeys, runBoardWrite } from "#lib/api/board.ts";

  type Props = { messageId: string; pointId: string; summary: string; messageRevision: number; handlingRevision: number };
  let { messageId, pointId, summary, messageRevision, handlingRevision }: Props = $props();

  const qc = useQueryClient();
  let answer = $state("");
  let busy = $state(false);
  let error = $state<string | null>(null);
  let requestId = $state<string | null>(null);
  const id = $derived(`decision-${messageId}-${pointId}`);

  async function send(event: SubmitEvent) {
    event.preventDefault();
    if (busy) return;
    if (!answer.trim()) { error = "Write your decision."; return; }
    requestId ??= newRequestId();
    busy = true;
    const result = await runBoardWrite("inbox_answer_decision", { message_id: messageId, point_id: pointId, answer: answer.trim(), expected_message_revision: messageRevision, expected_handling_revision: handlingRevision }, requestId);
    busy = false;
    if (result.ok) {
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

<form class="space-y-2 rounded-lg border border-border p-3" onsubmit={send} novalidate>
  <label for={id} class="text-body-sm font-medium">To decide: {summary}</label>
  <Textarea {id} rows={2} bind:value={answer} disabled={busy} aria-describedby={error ? `${id}-error` : undefined} />
  {#if error}<p id={`${id}-error`} role="alert" class="text-body-sm text-destructive">{error}</p>{/if}
  <Button size="sm" type="submit" disabled={busy}>{busy ? "Sending…" : "Send decision"}</Button>
</form>
