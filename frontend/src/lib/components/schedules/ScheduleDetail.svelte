<script lang="ts">
  /** One wake-up to read: what it tells its agent, when, and how its last runs went. */
  import type { Snippet } from "svelte";
  import Info from "@lucide/svelte/icons/info";
  import EngineMark from "#lib/components/engines/EngineMark.svelte";
  import type { AgentAddress } from "#lib/api/agentMessaging.ts";
  import type { ScheduleDetail } from "#lib/api/schedules.ts";
  import { Fact, Facts, Notice, StateBlock, StatusDot, Timestamp } from "#lib/components/page/index.ts";
  import { InfoTip } from "#lib/components/ui/tooltip/index.ts";
  import { runLine, type ScheduleAttention } from "./schedule-state";
  import { elsewhere, secondsWords, timingWords } from "./wake-timing";

  type Props = {
    detail: ScheduleDetail | undefined;
    error: Error | null;
    onRetry: () => void;
    agent: AgentAddress | undefined;
    /** Why it is stuck, as its row says it. */
    attention: ScheduleAttention | null;
    /** Who created or changed it: "You", "An agent on forge.example.net". */
    actor: (id: string) => string;
    /** The remedy for a wake-up that is stuck; nothing for somebody who may only read. */
    remedy?: Snippet;
  };
  let { detail, error, onRetry, agent, attention, actor, remedy }: Props = $props();
  const row = $derived(detail?.schedule);
  const here = Intl.DateTimeFormat().resolvedOptions().timeZone;
  let all = $state(false);
  const FEW = 8;
</script>

{#if error && !detail}
  <StateBlock state="error" cause={error} message={`Could not load this wake-up: ${error.message}`} {onRetry} />
{:else if !detail || !row}
  <StateBlock state="loading" rows={4} />
{:else}
  {#if attention}<Notice tone="warning" title={attention.text} description={attention.kind === "enable_again" ? "See its last runs below before you turn it on again." : undefined} action={remedy} />{/if}
  <p class="whitespace-pre-wrap rounded-lg bg-muted px-4 py-3 text-body [overflow-wrap:anywhere]" data-testid="wake-prompt">{row.prompt}</p>
  <Facts label="About this wake-up">
    <Fact label="Agent">
      {#if agent}<span class="flex flex-wrap items-center gap-x-1.5"><EngineMark engine={agent.engine} labelled class="text-muted-foreground" />{agent.name || agent.alias || agent.username}{#if agent.fqdn}{" "}<span class="text-muted-foreground">on {agent.fqdn}</span>{/if}</span>
      {:else}Unknown agent{" "}<span class="break-all font-mono text-body-sm text-muted-foreground">{row.target}</span>{/if}
    </Fact>
    <Fact label="When">
      {timingWords(row) ?? ""}{#if row.kind === "once" && row.at}{" "}<Timestamp value={row.at} absolute />{/if}
      {#if row.kind === "cron"}{" "}<span class="font-mono text-body-sm text-muted-foreground">{row.cron}</span>{#if elsewhere(row, here)}<span class="block text-body-sm text-muted-foreground">{row.timezone}</span>{/if}{/if}
    </Fact>
    <Fact label="After a crash">
      {#if row.persistent}Carries on{row.max_recovery_attempts ? `, up to ${row.max_recovery_attempts} times` : ""}{#if row.progress_timeout_seconds}<span class="block text-body-sm text-muted-foreground">Hangs after {secondsWords(row.progress_timeout_seconds)} without progress</span>{/if}
      {:else}Waits for the next time{/if}
    </Fact>
    <Fact label="Set up by">{actor(row.created_by)}</Fact>
    {#if row.updated_by !== row.created_by}<Fact label="Last changed by">{actor(row.updated_by)}</Fact>{/if}
  </Facts>

  <section class="space-y-1" aria-labelledby="wake-history">
    <h3 id="wake-history" class="flex items-center gap-1.5 text-h3">History
      <InfoTip label="About the history" class="-my-1 min-h-7 min-w-7 justify-center text-muted-foreground hover:text-foreground"><Info class="h-3.5 w-3.5" aria-hidden="true" />{#snippet content()}A wake-up has succeeded only when its agent says so. One that was started again may have done some of its work twice.{/snippet}</InfoTip>
    </h3>
    {#if !detail.runs.length}<p class="py-2 text-body text-muted-foreground">It has not woken anybody yet.</p>
    {:else}
      <ol class="divide-y text-body">
        {#each all ? detail.runs : detail.runs.slice(0, FEW) as run (run.id)}
          {@const line = runLine(run)}
          <li class="flex items-baseline justify-between gap-4 py-2">
            <span class="min-w-0">
              <span class="mr-2 inline-flex w-2">{#if line.dot}<StatusDot state={line.dot} class="translate-y-[-1px]" />{/if}</span><span class={line.dot === "failed" ? "font-medium text-destructive" : undefined}>{line.words}</span>{#if line.notes.length || line.next}<span class="text-body-sm text-muted-foreground">{" · "}{line.notes.join(" · ")}{#if line.next}{line.notes.length ? " · " : ""}next try{" "}<Timestamp value={line.next} />{/if}</span>{/if}
            </span>
            <Timestamp value={run.due_at} class="shrink-0 text-body-sm text-muted-foreground" />
          </li>
        {/each}
      </ol>
      {#if !all && detail.runs.length > FEW}<button type="button" class="link min-h-8 text-body-sm pointer-coarse:min-h-11" onclick={() => (all = true)}>Show all {detail.runs.length}</button>{/if}
    {/if}
  </section>
{/if}
