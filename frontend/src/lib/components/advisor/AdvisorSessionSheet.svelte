<script lang="ts">
  /**
   * One Fleet Advisor session: who asked, on which model, and every turn's
   * question and answer. The turns need `agent_portal.reveal_transcript`; without
   * it the sheet shows the row's metadata and says why the text is missing.
   */
  import * as Sheet from "#lib/components/ui/sheet/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { Skeleton } from "#lib/components/ui/skeleton/index.ts";
  import { CopyButton } from "#lib/components/ui/copy-button/index.ts";
  import StateBlock from "#lib/components/page/StateBlock.svelte";
  import Timestamp from "#lib/components/page/Timestamp.svelte";
  import {
    ADVISOR_STATUS_WORDS,
    ADVISOR_TURN_WORDS,
    advisorSessionQuery,
    durationWords,
    type AdvisorSessionRow,
    type AdvisorTurn,
  } from "#lib/api/advisor.ts";

  type Props = {
    row: AdvisorSessionRow | null;
    canReveal: boolean;
    canManage: boolean;
    onOpenChange: (open: boolean) => void;
    onStop: (row: AdvisorSessionRow) => void;
  };
  let { row, canReveal, canManage, onOpenChange, onStop }: Props = $props();

  const query = advisorSessionQuery(() => row?.advisor_session_id ?? null, () => canReveal);
  const detail = $derived(query.data);
  const live = $derived(row !== null && (row.status === "open" || row.status === "starting"));
  const who = $derived(row ? (row.caller.name ?? row.caller.address_id) : "");
  const turnFacts = (turn: AdvisorTurn) =>
    ["", turn.kind, ADVISOR_TURN_WORDS[turn.status], turn.verdict ? `verdict ${turn.verdict}` : "", turn.model ? `${turn.model}${turn.effort ? ` (${turn.effort})` : ""}` : ""]
      .filter((part, index) => index === 0 || part)
      .join(" · ");
  const diagnosticText = (value: Record<string, unknown> | null) => (value ? Object.entries(value).map(([k, v]) => `${k}: ${String(v)}`).join(" · ") : null);
</script>

<Sheet.Root open={row !== null} {onOpenChange}>
  <Sheet.Content side="right" class="w-full overflow-y-auto sm:max-w-2xl">
    {#if row}
      <Sheet.Header>
        <Sheet.Title class="break-words">Advisor for {who}</Sheet.Title>
        <Sheet.Description>
          {ADVISOR_STATUS_WORDS[row.status]}{row.busy ? " · answering" : ""} · {row.kind} · started <Timestamp value={row.created_at} />
        </Sheet.Description>
      </Sheet.Header>

      <div class="mt-4 space-y-5">
        <dl class="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-caption [&>dd]:[overflow-wrap:anywhere]">
          <dt class="text-muted-foreground">Caller</dt>
          <dd>{who}{#if row.caller.host}{" "}<span class="text-muted-foreground">on {row.caller.host}</span>{/if}{#if row.caller.engine}{" "}<span class="text-muted-foreground">· {row.caller.engine}</span>{/if}</dd>
          <dt class="text-muted-foreground">Model</dt>
          <dd>{row.engine && row.model ? `${row.engine}/${row.model}` : "not recorded"}{#if row.effort}{" "}<span class="text-muted-foreground">· effort {row.effort}</span>{/if}</dd>
          <dt class="text-muted-foreground">Turns</dt>
          <dd>{row.turns}{#if row.verdict}{" "}<span class="text-muted-foreground">· last verdict {row.verdict}</span>{/if}</dd>
          <dt class="text-muted-foreground">Duration</dt>
          <dd>{durationWords(row.duration_seconds)}{#if row.close_reason}{" "}<span class="text-muted-foreground">· ended: {row.close_reason}</span>{/if}</dd>
          {#if detail?.diagnostic}
            <dt class="text-muted-foreground">Diagnostic</dt>
            <dd class="break-words font-mono">{diagnosticText(detail.diagnostic)}</dd>
          {/if}
          <dt class="text-muted-foreground">Session</dt>
          <dd class="flex items-center gap-1 font-mono"><span class="min-w-0 break-all">{row.advisor_session_id}</span><CopyButton value={row.advisor_session_id} variant="ghost" size="icon" class="h-7 w-7 shrink-0" aria-label="Copy advisor session id" toastMessage="Advisor session id copied" /></dd>
        </dl>

        <section aria-labelledby="advisor-turns-heading" class="space-y-3">
          <h3 id="advisor-turns-heading" class="section-label">Turns</h3>
          {#if !canReveal}
            <p class="text-caption text-muted-foreground">Questions and answers need the agent_portal.reveal_transcript capability.</p>
          {:else if query.isPending}
            <div class="space-y-2"><Skeleton class="h-16 w-full" /><Skeleton class="h-16 w-full" /></div>
          {:else if query.isError}
            <StateBlock state="error" cause={query.error} message={`Could not load the turns: ${query.error.message}`} onRetry={() => query.refetch()} retryLabel="Retry turns" />
          {:else if !detail || detail.turn_log.length === 0}
            <p class="text-caption text-muted-foreground">No turn recorded. Sessions opened before turn recording show their count only.</p>
          {:else}
            <ol class="space-y-4">
              {#each detail.turn_log as turn (turn.turn)}
                <li class="space-y-2 border-b border-border pb-4">
                  <p class="text-caption text-muted-foreground">
                    <span class="font-medium text-foreground">Turn {turn.turn}</span>
                    {turnFacts(turn)} · <Timestamp value={turn.started_at} />{turn.duration_seconds !== null ? ` · ${durationWords(turn.duration_seconds)}` : ""}
                  </p>
                  {#if turn.diagnostic}<p class="break-words font-mono text-caption text-muted-foreground">{diagnosticText(turn.diagnostic)}</p>{/if}
                  <div>
                    <p class="section-label mb-1">Question</p>
                    <pre class="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted p-2 text-caption">{turn.question ?? "Not recorded (asked before turn recording)."}</pre>
                  </div>
                  <div>
                    <p class="section-label mb-1">Answer</p>
                    {#if turn.reply}
                      <pre class="max-h-96 overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted p-2 text-caption">{turn.reply}</pre>
                    {:else}
                      <p class="text-caption text-muted-foreground">{turn.status === "pending" ? "The advisor is still answering." : "No answer was returned."}</p>
                    {/if}
                  </div>
                </li>
              {/each}
            </ol>
          {/if}
        </section>

        {#if live}
          <section aria-labelledby="advisor-stop-heading" class="space-y-2 border-t border-border pt-4">
            <h3 id="advisor-stop-heading" class="section-label">Stop</h3>
            <p class="text-caption text-muted-foreground">Ends this advisor now. Its caller is told; an unanswered question is reported as failed.</p>
            <Button variant="destructive" size="sm" disabled={!canManage} title={canManage ? undefined : "Stopping an advisor needs the agent_messaging.manage capability"} onclick={() => onStop(row!)}>Stop advisor</Button>
          </section>
        {/if}
      </div>
    {/if}
  </Sheet.Content>
</Sheet.Root>
