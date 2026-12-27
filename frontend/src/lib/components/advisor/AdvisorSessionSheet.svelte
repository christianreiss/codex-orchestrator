<script lang="ts">
  /** One advisor session in a side sheet, read as question and answer, with its facts below. The text needs `agent_portal.reveal_transcript`. */
  import EngineMark from "#lib/components/engines/EngineMark.svelte";
  import { Fact, Facts, MoreOptions, ReadOnly, StateBlock, StatusDot, Timestamp } from "#lib/components/page/index.ts";
  import MessageContent from "#lib/components/portal/MessageContent.svelte";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { CopyButton } from "#lib/components/ui/copy-button/index.ts";
  import * as Sheet from "#lib/components/ui/sheet/index.ts";
  import { advisorSessionQuery, durationWords, type AdvisorSessionRow, type AdvisorTurn } from "#lib/api/advisor.ts";
  import { answerWords, endedWords, kindWords, sessionState, unansweredWords } from "./advisor-words";

  type Props = {
    open: boolean;
    row: AdvisorSessionRow | null;
    canReveal: boolean;
    canManage: boolean;
    onClose: () => void;
    onStop: (row: AdvisorSessionRow) => void;
  };
  let { open, row, canReveal, canManage, onClose, onStop }: Props = $props();

  const query = advisorSessionQuery(() => row?.advisor_session_id ?? null, () => open && canReveal);
  const detail = $derived(query.data);
  const live = $derived(row !== null && (row.status === "open" || row.status === "starting"));
  const who = $derived(row ? (row.caller.name ?? row.caller.address_id) : "");
  const now = $derived(row && sessionState(row));
  /** What stands in the answer's place while there is none. The line under the name already says why a whole session failed. */
  const noAnswer = (turn: AdvisorTurn) => (turn.status === "pending" ? "The advisor is still answering." : now?.note ? "Nobody answered." : (unansweredWords(turn.diagnostic?.code) ?? "No answer was returned."));
  /** What the server says to do about a session that failed. */
  const advice = $derived(row?.status === "failed" && typeof detail?.diagnostic?.action === "string" ? detail.diagnostic.action : null);
  /** What the server recorded about a failure, each line once: about the session, then what only a single question adds. */
  const technical = $derived.by(() => {
    const lines = (value: Record<string, unknown> | null | undefined) => Object.entries(value ?? {}).filter(([key, entry]) => entry !== null && key !== "action").map(([key, entry]) => `${key}: ${String(entry)}`);
    const session = lines(detail?.diagnostic);
    const turns = (detail?.turn_log ?? []).map((turn) => ({ label: `Question ${turn.turn}`, lines: lines(turn.diagnostic).filter((line) => !session.includes(line)) }));
    return [{ label: "Session", lines: session }, ...turns].filter((part) => part.lines.length);
  });
</script>

<Sheet.Root {open} onOpenChange={(next) => { if (!next) onClose(); }}>
  <Sheet.Content side="right" class="flex w-full flex-col gap-6 sm:max-w-2xl">
    {#if row && now}
      <Sheet.Header>
        <Sheet.Title class="[overflow-wrap:anywhere]">{who}</Sheet.Title>
        <Sheet.Description>
          <span class="flex flex-wrap items-baseline gap-x-2">
            {#if now.dot}<StatusDot state={now.dot} class="translate-y-[-1px]" />{/if}
            <span class={now.dot === "failed" ? "font-medium text-destructive" : "font-medium text-foreground"}>{now.words}</span>
            {#if now.note}<span>{now.note}</span>{/if}
            <span aria-hidden="true">·</span><span>{kindWords(row.kind)}, <Timestamp value={row.created_at} /></span>
          </span>
        </Sheet.Description>
        <!-- What to do about a failure stands with it, not at the end of the record. -->
        {#if advice}<p class="pt-1 text-body [overflow-wrap:anywhere]">{advice}</p>{/if}
      </Sheet.Header>

      {#if !canReveal}
        <p class="text-body-sm text-muted-foreground">Questions and answers need <code class="font-mono text-caption">agent_portal.reveal_transcript</code>.</p>
      {:else if query.isPending}
        <StateBlock state="loading" rows={3} message="Loading question and answer" />
      {:else if query.isError}
        <StateBlock state="error" cause={query.error} message={`Could not load question and answer: ${query.error.message}`} onRetry={() => void query.refetch()} retryLabel="Retry turns" />
      {:else if !detail?.turn_log.length}
        <p class="text-body text-muted-foreground">{row.status === "starting" ? "The advisor is starting." : "Nothing was recorded."}</p>
      {:else}
        <ol class="space-y-8" aria-label="Questions and answers">
          {#each detail.turn_log as turn (turn.turn)}
            <li class="space-y-4">
              <div class="rounded-xl bg-secondary px-4 py-3">
                <p class="mb-1 flex flex-wrap items-center gap-x-2 text-body-sm text-muted-foreground">{#if row.caller.engine}<EngineMark engine={row.caller.engine} class="h-3.5 w-3.5" />{/if}<span class="font-medium text-foreground">{who}</span><Timestamp value={turn.started_at} /></p>
                {#if turn.question}<MessageContent text={turn.question} />{:else}<p class="text-body-sm text-muted-foreground">Not recorded (asked before turn recording).</p>{/if}
              </div>
              <div class="px-4">
                <p class="mb-1 flex flex-wrap items-center gap-x-2 text-body-sm text-muted-foreground"><span class="font-medium text-foreground">Advisor</span>{#if answerWords(turn.verdict)}<span class="font-medium text-foreground">{answerWords(turn.verdict)?.toLowerCase()}</span>{/if}{#if turn.reply && turn.duration_seconds !== null}<span>after {durationWords(turn.duration_seconds)}</span>{/if}</p>
                {#if turn.reply}<MessageContent text={turn.reply} />{:else}<p class="text-body">{noAnswer(turn)}</p>{/if}
              </div>
            </li>
          {/each}
        </ol>
      {/if}

      <Facts>
        <Fact label="Asked from"><span class="flex flex-wrap items-baseline gap-1.5">{#if row.caller.engine}<EngineMark engine={row.caller.engine} labelled class="self-center" />{/if}{row.caller.host ?? "Unknown host"}</span></Fact>
        <Fact label="Model">{#if row.engine && row.model}<span class="flex flex-wrap items-baseline gap-1.5"><EngineMark engine={row.engine} labelled class="self-center" />{row.model}{#if row.effort}<span class="text-muted-foreground">{row.effort} effort</span>{/if}</span>{:else}Not recorded{/if}</Fact>
        {#if row.turns > 0}<Fact label="Answers" value={row.turns} />{/if}
        <Fact label="Open for">{durationWords(row.duration_seconds)}{#if row.close_reason && !now.note}<span class="text-muted-foreground">, {endedWords(row.close_reason)}</span>{/if}</Fact>
        <Fact label="Session id"><span class="flex items-start gap-1"><span class="min-w-0 break-all font-mono text-body-sm">{row.advisor_session_id}</span><CopyButton value={row.advisor_session_id} variant="ghost" size="icon-sm" class="-my-1.5 shrink-0" aria-label="Copy advisor session id" toastMessage="Session id copied" /></span></Fact>
      </Facts>
      {#if technical.length}
        <MoreOptions label="Technical details">
          <Facts label="Technical details">{#each technical as part (part.label)}<Fact label={part.label}>{#each part.lines as line (line)}<span class="block break-words font-mono text-body-sm">{line}</span>{/each}</Fact>{/each}</Facts>
        </MoreOptions>
      {/if}

      {#if live}
        <Sheet.Footer>
          {#if canManage}<Button variant="ghost" class="-ml-3 mr-auto hover:text-destructive" onclick={() => onStop(row)}>Stop advisor</Button>{:else}<ReadOnly needs="agent_messaging.manage" class="mr-auto" />{/if}
        </Sheet.Footer>
      {/if}
    {/if}
  </Sheet.Content>
</Sheet.Root>
