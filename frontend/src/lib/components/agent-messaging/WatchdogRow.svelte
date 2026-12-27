<script lang="ts">
  /** The watchdog of one agent as a settings row: it resumes the same session after a crash, a hang or a capacity stop. */
  import { toast } from "svelte-sonner";
  import { watchdogMutation, watchdogsQuery } from "#lib/api/watchdogs.ts";
  import { Fact, Facts, notLoaded, notSaved, SettingsRow, Timestamp } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  import { focusInvalid } from "#lib/utils/first-focus.ts";
  import { plural } from "#lib/verdict/verdict.ts";
  import { watchdogLive, watchdogWords } from "./messaging-words";

  let { target, canManage, eligible }: { target: string; canManage: boolean; eligible: boolean } = $props();
  const uid = $props.id();
  const query = watchdogsQuery(() => target);
  const change = watchdogMutation();

  let open = $state(false);
  let taskKey = $state("");
  let continuation = $state("");
  let hours = $state(2);
  let minutes = $state(10);

  const quotaRun = $derived(query.data?.quota_runs?.[0]);
  const current = $derived(query.data?.watchdogs.find((item) => watchdogLive(item.status)) ?? (quotaRun ? undefined : query.data?.watchdogs[0]));
  const active = $derived(!!current && watchdogLive(current.status));
  const quota = $derived(current?.quota ?? quotaRun?.quota);
  const status = $derived(current?.status ?? quotaRun?.status);
  const failure = $derived(current?.last_error ?? quotaRun?.last_error);
  const value = $derived(query.isError ? "Status unavailable" : query.isPending ? "Loading…" : status ? watchdogWords(status) : "Off");
  /** Sent with something missing. */
  let asked = $state(false);
  const missing = $derived({
    task: taskKey.trim() ? undefined : "Give the task a name.",
    text: continuation.trim() ? undefined : "Say what it should go on with.",
    hours: hours > 0 ? undefined : "More than 0.",
    minutes: minutes > 0 ? undefined : "At least 1.",
  });

  function turnOn(form: HTMLFormElement) {
    if (change.isPending) return;
    if (Object.values(missing).some(Boolean)) { asked = true; return void focusInvalid(form); }
    asked = false;
    change.mutate(
      { body: { target, task_key: taskKey.trim(), continuation: continuation.trim(), duration_seconds: Math.round(hours * 3600), progress_timeout_seconds: Math.round(minutes * 60) } },
      { onSuccess: () => { toast.success("Watchdog is on"); } },
    );
  }
  function turnOff() {
    if (current) change.mutate({ id: current.id, body: { version: current.version } }, { onSuccess: () => { toast.success("Watchdog is off"); } });
  }
</script>

{#snippet info()}
  <p>It resumes the same session after a crash, a hang or a capacity stop.</p>
  <p>It ends when the task is done, the agent exits cleanly, somebody stops it or its time is up.</p>
  <p>The agent reports every 15 seconds. After an unclear crash a step may run twice.</p>
{/snippet}

{#snippet facts()}
  {#if status}
    <Facts>
      {#if current}
        <Fact label="Task" value={current.task_key} mono />
        <Fact label={active ? "Until" : "Was set until"}><Timestamp value={current.deadline_at} absolute /></Fact>
        <Fact label="Last progress"><Timestamp value={current.last_progress_at} fallback="None" /></Fact>
        <Fact label="Last wake-up"><Timestamp value={current.last_wake_at} fallback="None" /></Fact>
        <Fact label="Next wake-up"><Timestamp value={current.next_wake_at} fallback="None" /></Fact>
        <Fact label="Recovered" value={plural(current.recovery_count, "time", "times")} />
      {:else if quotaRun}<Fact label="Next attempt"><Timestamp value={quotaRun.next_attempt_at} absolute /></Fact>{/if}
      {#if quota}<Fact label="Waits for quota">{quota.window} limit, resets <Timestamp value={quota.reset_at} fallback="at an unknown time" absolute />, {plural(quota.attempts, "attempt", "attempts")}</Fact>{/if}
      {#if failure}<Fact label="Last problem" value={failure} mono />{/if}
    </Facts>
  {/if}
{/snippet}

<SettingsRow
  label="Watchdog" {value} {info} bind:open testId="watchdog-panel" pending={change.isPending}
  description={eligible || active || !canManage ? undefined : "Only for an agent that can be reached and keeps its session"}
  error={query.isError ? notLoaded(query.error) : change.error ? notSaved(change.error) : null} onRetry={query.isError ? () => void query.refetch() : undefined}
  children={status || (canManage && eligible) ? editor : undefined}
/>

{#snippet editor()}
  {@render facts()}
  {#if canManage && active}<Button variant="outline" size="sm" disabled={change.isPending} onclick={turnOff}>Turn off watchdog</Button>
  {:else if canManage && eligible}
    <form class="space-y-4" aria-label="Watchdog" novalidate onsubmit={(event) => { event.preventDefault(); turnOn(event.currentTarget); }}>
      <FormField id="{uid}-task" label="Task name" hint="Stays the same for the whole task" error={asked ? missing.task : undefined}>{#snippet children({ describedBy, invalid })}<Input id="{uid}-task" bind:value={taskKey} aria-describedby={describedBy} aria-invalid={invalid} />{/snippet}</FormField>
      <FormField id="{uid}-text" label="What to continue with" hint="The task and when it is done" error={asked ? missing.text : undefined}>{#snippet children({ describedBy, invalid })}<Textarea id="{uid}-text" bind:value={continuation} rows={3} aria-describedby={describedBy} aria-invalid={invalid} />{/snippet}</FormField>
      <div class="flex flex-wrap gap-4">
        <FormField id="{uid}-hours" label="Watch for (hours)" class="w-36" error={asked ? missing.hours : undefined}>{#snippet children({ describedBy, invalid })}<Input id="{uid}-hours" type="number" min={1 / 60} max={168} step="any" bind:value={hours} aria-describedby={describedBy} aria-invalid={invalid} />{/snippet}</FormField>
        <FormField id="{uid}-minutes" label="No progress for (minutes)" class="w-44" error={asked ? missing.minutes : undefined}>{#snippet children({ describedBy, invalid })}<Input id="{uid}-minutes" type="number" min={1} max={10080} bind:value={minutes} aria-describedby={describedBy} aria-invalid={invalid} />{/snippet}</FormField>
      </div>
      <Button type="submit" size="sm" disabled={change.isPending}>Turn on watchdog</Button>
    </form>
  {/if}
{/snippet}
