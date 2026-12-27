<script lang="ts">
  /** What task supervision knows of one agent: silent while there is nothing to supervise. */
  import { supervisorQuery, supervisorPause } from "#lib/api/supervisor.ts";
  import { Fact, Facts, StateBlock } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { formatDateTime } from "#lib/utils/format.ts";

  let { target }: { target: string } = $props();
  const query = supervisorQuery();
  const pause = supervisorPause();
  const work = $derived(query.data?.states?.find((entry) => entry.target === target));
  const handoffs = $derived((query.data?.dependencies ?? []).filter((entry) => `agent:${entry.waiterAddressId}` === target));
  const STATES: Record<string, string> = { working: "Working", waiting_agent: "Waiting for an agent", waiting_user: "Waiting for user input", completed: "Completed", canceled: "Canceled" };
  const when = (value: string | null) => (value ? formatDateTime(value) : "—");
  const running = $derived(work && ["working", "waiting_agent", "waiting_user"].includes(work.state));
</script>

{#if $authStore.can("agent_messaging.read") && (work || handoffs.length || query.isError)}
  <section class="space-y-2" aria-label="Task supervision">
    <h3 class="section-label">Task supervision</h3>
    {#if query.isError}<StateBlock state="stale" cause={query.error} message="Supervision could not be read." description={query.data ? "Showing the last state." : ""} onRetry={() => void query.refetch()} />{/if}
    {#if work}
      <p class="text-body">{STATES[work.state] ?? work.state}{work.paused ? " · Recovery paused" : ""}</p>
      {#if work.escalation}<p role="status" class="break-words text-body text-warning">Needs attention: {work.escalation.replaceAll("_", " ")}</p>{/if}
      {#if work.reason}<p class="break-words text-body-sm text-muted-foreground">{work.reason}</p>{/if}
      <Facts label="Task supervision">
        {#if work.waitingForAddressId}<Fact label="Waiting for" mono><span class="break-all">agent:{work.waitingForAddressId}</span></Fact>{/if}
        <Fact label="Last progress" value={when(work.lastProgressAt)} />
        <Fact label="Recovery attempts" value={`${work.attempts} / 5`} />
        <Fact label="Next attempt" value={when(work.nextAttemptAt)} />
        {#if work.deadlineAt}<Fact label="Recovery deadline" value={when(work.deadlineAt)} />{/if}
      </Facts>
      {#if !work.watchdogId && ["working", "waiting_agent"].includes(work.state)}<p class="text-body-sm text-muted-foreground">Handoffs are watched. Automatic restart is not armed.</p>{/if}
      {#if running && !work.paused}<Button variant="outline" size="sm" disabled={!$authStore.can("agent_messaging.manage") || query.isError || pause.isPending} onclick={() => void pause.mutateAsync(work).catch(() => {})}>Pause recovery</Button>{/if}
      {#if pause.isError}<p role="alert" class="text-body-sm text-destructive">Recovery could not be paused: {pause.error.message}</p>{/if}
    {/if}
    {#each handoffs as entry (entry.id)}<p class="break-all text-body-sm text-muted-foreground">Waits for agent:{entry.dependencyAddressId} · Work {entry.messageId ?? entry.workflowTaskId}</p>{/each}
  </section>
{/if}
