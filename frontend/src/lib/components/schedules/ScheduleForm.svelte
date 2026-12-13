<script lang="ts">
  import DraftGuard from "#lib/components/page/DraftGuard.svelte";
  /** Create or edit one timed wake-up. Persistent recovery lives under Recovery and resume limits. */
  import { toast } from "svelte-sonner";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { Label } from "#lib/components/ui/label/index.ts";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import { Checkbox } from "#lib/components/ui/checkbox/index.ts";
  import type { AgentAddress } from "#lib/api/agentMessaging.ts";
  import type { Schedule } from "#lib/api/schedules.ts";
  import AgentSelect from "./AgentSelect.svelte";

  type Props = {
    /** The wake-up being edited, or null for a new one. */
    schedule: Schedule | null;
    dirty?: boolean;
    agents: AgentAddress[];
    agentsError?: string;
    pending: boolean;
    onSubmit: (method: "POST" | "PATCH", id: string | undefined, body: Record<string, unknown>) => void;
    onCancel: () => void;
  };
  let { schedule, agents, agentsError, pending, onSubmit, onCancel, dirty = $bindable(false) }: Props = $props();

  // The form is remounted per open (keyed by the caller), so seeding once is correct.
  /* svelte-ignore state_referenced_locally */
  const seed = schedule;
  let name = $state(seed?.name ?? "");
  let target = $state(seed?.target ?? "");
  let prompt = $state(seed?.prompt ?? "");
  let kind = $state<Schedule["kind"]>(seed?.kind ?? "interval");
  let at = $state(seed?.at ?? "");
  let cron = $state(seed?.cron ?? "0 9 * * *");
  let interval = $state(seed?.interval_minutes ?? 5);
  let timezone = $state(seed?.timezone ?? "Europe/Berlin");
  let enabled = $state(seed?.enabled ?? true);
  let persistent = $state(seed?.persistent ?? false);
  let timeout = $state<number | undefined>(seed?.progress_timeout_seconds ?? undefined);
  let recoveryLimit = $state<number | undefined>(seed?.max_recovery_attempts ?? undefined);

  // svelte-ignore state_referenced_locally
  const baseline = JSON.stringify([name, target, prompt, kind, at, cron, interval, timezone, enabled, persistent, timeout, recoveryLimit]);
  $effect(() => { dirty = JSON.stringify([name, target, prompt, kind, at, cron, interval, timezone, enabled, persistent, timeout, recoveryLimit]) !== baseline; });
  let targetError = $state(false);
  function cancel() { if (!dirty || window.confirm("Discard the wake-up draft?")) { dirty = false; onCancel(); } }

  function save(event: SubmitEvent) {
    event.preventDefault();
    targetError = !target;
    if (!target) {
      toast.error("Choose a target agent");
      return;
    }
    onSubmit(seed ? "PATCH" : "POST", seed?.id, {
      ...(seed ? { version: seed.version } : {}),
      name,
      target,
      prompt,
      kind,
      at: kind === "once" ? at : null,
      cron: kind === "cron" ? cron : null,
      interval_minutes: kind === "interval" ? interval : null,
      timezone,
      enabled,
      persistent,
      max_recovery_attempts: persistent ? (recoveryLimit ?? null) : null,
      progress_timeout_seconds: persistent ? timeout : null,
    });
  }
</script>

<DraftGuard {dirty} />
<form onsubmit={save} class="grid gap-4 sm:grid-cols-2">
  <fieldset disabled={pending} class="contents">
  <div class="space-y-1.5">
    <Label for="schedule-name">Name</Label>
    <Input id="schedule-name" bind:value={name} required maxlength={120} />
  </div>
  <div class="space-y-1.5">
    <span class="text-body-sm font-medium">Target agent</span>
    <AgentSelect bind:value={target} {agents} />
    {#if targetError}<p role="alert" class="text-body-sm text-destructive">Choose a target agent.</p>{/if}
    {#if agentsError}<p role="alert" class="text-caption text-destructive">{agentsError}</p>{/if}
  </div>
  <div class="space-y-1.5 sm:col-span-2">
    <Label for="schedule-prompt">Prompt</Label>
    <Textarea id="schedule-prompt" bind:value={prompt} required maxlength={30000} />
  </div>

  <div class="space-y-1.5">
    <Label for="schedule-kind">Timing</Label>
    <SimpleSelect id="schedule-kind" class="w-full" value={kind} onValueChange={(value) => (kind = value as Schedule["kind"])} options={[{ value: "once", label: "Once" }, { value: "interval", label: "Every X minutes" }, { value: "cron", label: "Cron" }]} />
  </div>
  <div class="space-y-1.5">
    {#if kind === "once"}
      <Label for="schedule-at">Time (RFC3339, including offset)</Label>
      <Input id="schedule-at" bind:value={at} placeholder="2026-10-09T09:00:00+02:00" required />
    {:else if kind === "interval"}
      <Label for="schedule-interval">Interval in minutes</Label>
      <Input id="schedule-interval" type="number" min={1} max={525600} bind:value={interval} required />
    {:else}
      <Label for="schedule-cron">Cron expression</Label>
      <Input id="schedule-cron" bind:value={cron} required placeholder="0 9 * * *" />
    {/if}
  </div>
  <div class="space-y-1.5">
    <Label for="schedule-timezone">Timezone</Label>
    <Input id="schedule-timezone" bind:value={timezone} required />
  </div>
  <label class="flex items-center gap-2 self-end pb-2 text-body-sm"><Checkbox bind:checked={enabled} /> Enabled</label>

  <details class="rounded-md border px-3 py-2 sm:col-span-2" open={persistent}>
    <summary class="cursor-pointer select-none text-body font-medium">Recovery and resume limits</summary>
    <div class="mt-3 space-y-3">
      <label class="flex items-start gap-2 text-body-sm">
        <Checkbox class="mt-0.5" bind:checked={persistent} />
        <span>Persistent recovery — explicitly resume after crash, hang or capacity failure</span>
      </label>
      <p class="text-caption text-muted-foreground">Off by default. Repeating alone does not enable recovery. Requires a known native session and an active host worker. Missing transcripts block recovery.</p>
      {#if persistent}
        <div class="space-y-1.5">
          <Label for="schedule-recovery-limit">Maximum recovery attempts (empty means unlimited)</Label>
          <Input id="schedule-recovery-limit" type="number" min={1} max={10000} bind:value={recoveryLimit} />
          <p class="text-caption text-muted-foreground">Retries use exponential backoff with jitter and respect provider reset times. The whole schedule pauses when its limit is reached.</p>
        </div>
        <div class="space-y-1.5">
          <Label for="schedule-timeout">Progress timeout in seconds</Label>
          <Input id="schedule-timeout" type="number" min={60} max={604800} bind:value={timeout} required />
          <p class="text-caption text-muted-foreground">After this interval without observed progress, the Linux supervisor may stop its own process and resume the session. Active child tools prevent a timeout.</p>
        </div>
      {/if}
    </div>
  </details>

  <div class="flex gap-2 sm:col-span-2">
    <Button type="submit" disabled={pending}>{pending ? "Saving…" : "Save schedule"}</Button>
    <Button type="button" variant="outline" onclick={cancel}>Cancel</Button>
  </div>
  </fieldset>
</form>
