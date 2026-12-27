<script lang="ts">
  /**
   * The fields of one wake-up: which agent, what it should do, and when. The name follows the first words
   * unless one is given. Everything with a sensible default sits under More options. A save carries only what
   * was changed here, and the version it was changed from: somebody else's change is never overwritten unseen.
   */
  import { untrack } from "svelte";
  import Info from "@lucide/svelte/icons/info";
  import type { AgentAddress } from "#lib/api/agentMessaging.ts";
  import type { Schedule } from "#lib/api/schedules.ts";
  import { DraftGuard, MoreOptions } from "#lib/components/page/index.ts";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { Label } from "#lib/components/ui/label/index.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import { Switch } from "#lib/components/ui/switch/index.ts";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  import { InfoTip } from "#lib/components/ui/tooltip/index.ts";
  import AgentSelect from "./AgentSelect.svelte";
  import ScheduleTiming from "./ScheduleTiming.svelte";
  import { wakeChanges } from "./schedule-state";
  import { timingDraft, timingFields, type TimingProblem } from "./wake-timing";

  type Props = {
    /** The wake-up being changed with its prompt, or null for a new one. The fields are filled once: the caller remounts the form per wake-up. */
    schedule: Schedule | null;
    agents: AgentAddress[];
    agentsError?: string;
    pending: boolean;
    dirty?: boolean;
    onSubmit: (body: Record<string, unknown>) => void;
  };
  let { schedule, agents, agentsError, pending, dirty = $bindable(false), onSubmit }: Props = $props();

  const here = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const seed = untrack(() => $state.snapshot(schedule) as Schedule | null);
  /** The newest state somebody has looked at here: a save names its version. */
  let seen = $state.raw(seed);
  let name = $state(seed?.name ?? "");
  let target = $state(seed?.target ?? "");
  let prompt = $state(seed?.prompt ?? "");
  let timing = $state(timingDraft(seed, here, Date.now()));
  let on = $state(seed?.enabled ?? true);
  let persistent = $state(seed?.persistent ?? false);
  const seconds = seed?.progress_timeout_seconds ?? null;
  // Seconds only for a stored value that is no whole number of minutes.
  const UNITS = { seconds: 1, minutes: 60, hours: 3600 } as const;
  type Unit = keyof typeof UNITS;
  const startUnit: Unit = !seconds ? "minutes" : seconds % 3600 === 0 ? "hours" : seconds % 60 === 0 ? "minutes" : "seconds";
  let unit = $state<Unit>(startUnit);
  let patience = $state<number | null>(seconds && seconds / UNITS[startUnit]);
  let attempts = $state<number | null>(seed?.max_recovery_attempts ?? null);

  const now = () => JSON.stringify([name, target, prompt, timing, on, persistent, unit, patience, attempts]);
  const start = untrack(now);
  $effect(() => { dirty = now() !== start; });
  const firstWords = $derived(prompt.trim().split("\n")[0]!.replace(/\s+/g, " ").slice(0, 60).trim());

  let missing = $state<{ target?: string; prompt?: string; patience?: string; timing?: TimingProblem }>({});
  let more = $state(false);
  const summary = $derived([timing.zone !== here && timing.zone, !on && "paused", persistent && "carries on after a crash"].filter(Boolean).join(", ") || undefined);
  // The clock of a wake-up starts again with every change of its timing: what stayed the same is not sent.
  const kept = JSON.stringify(timingFields(timingDraft(seed, here, 0), 0));
  const wait = $derived((patience ?? 0) * UNITS[unit]);
  /** The other fields, in the groups that only make sense together. */
  const groups = (): Record<string, unknown>[] => [
    { name: name.trim() || firstWords },
    { target },
    { prompt },
    { enabled: on },
    { persistent, progress_timeout_seconds: persistent ? wait : null, max_recovery_attempts: persistent ? attempts || null : null },
  ];
  const stored = untrack(() => groups().map((group) => JSON.stringify(group)));

  /** What somebody else changed since these fields were filled; empty while nobody did. */
  export function clash(): string {
    return seen && schedule && schedule.version !== seen.version ? wakeChanges(seen, schedule) : "";
  }
  /** Go on with what was typed here, on top of the other change. */
  export function keepMine(): void {
    seen = $state.snapshot(schedule) as Schedule | null;
  }

  /** The sheet's Save button. */
  export function submit(): void {
    const when = timingFields(timing, Date.now());
    const unchanged = !!seed && JSON.stringify(timingFields(timing, 0)) === kept;
    missing = {
      target: target ? undefined : "Choose an agent.",
      prompt: prompt.trim() ? undefined : "Say what the agent should do.",
      patience: persistent && !(Number.isInteger(wait) && wait >= 60 && wait <= 604_800) ? "Between 1 minute and 7 days." : undefined,
      timing: "problem" in when && !unchanged ? when.problem : undefined,
    };
    if (missing.patience || missing.timing?.field === "zone") more = true;
    if (Object.values(missing).some(Boolean)) return;
    onSubmit(Object.assign(
      seen ? { version: seen.version } : {},
      ...groups().filter((group, i) => !seed || JSON.stringify(group) !== stored[i]),
      unchanged || "problem" in when ? {} : when.fields,
    ));
  }
</script>

<DraftGuard {dirty} />
<fieldset disabled={pending} class="min-w-0 space-y-5">
  <div class="space-y-1.5">
    <p class="text-body font-medium" aria-hidden="true">Agent</p>
    <AgentSelect bind:value={target} {agents} label="Agent" invalid={missing.target && !target ? true : undefined} describedBy={missing.target ? "wake-target-error" : undefined} />
    {#if missing.target && !target}<p id="wake-target-error" role="alert" class="text-body-sm text-destructive">{missing.target}</p>{/if}
    {#if agentsError}<p role="alert" class="text-body-sm text-destructive">{agentsError}</p>{/if}
  </div>
  <FormField id="wake-prompt" label="What it should do" error={prompt.trim() ? undefined : missing.prompt}>
    {#snippet children(f)}<Textarea id="wake-prompt" class="min-h-28" bind:value={prompt} maxlength={30_000} aria-invalid={f.invalid} aria-describedby={f.describedBy} />{/snippet}
  </FormField>
  <ScheduleTiming bind:draft={timing} problem={missing.timing} disabled={pending} />
  <FormField id="wake-name" label="Name (optional)">
    {#snippet children()}<Input id="wake-name" bind:value={name} maxlength={120} autocomplete="off" placeholder={firstWords} />{/snippet}
  </FormField>
  <MoreOptions {summary} bind:open={more}>
    <FormField id="wake-zone" label="Time zone" error={missing.timing?.field === "zone" ? missing.timing.text : undefined}>
      {#snippet children(f)}
        <Input id="wake-zone" list="wake-zones" bind:value={timing.zone} autocomplete="off" spellcheck={false} aria-invalid={f.invalid} aria-describedby={f.describedBy} />
        <datalist id="wake-zones">{#each Intl.supportedValuesOf("timeZone") as zone (zone)}<option value={zone}></option>{/each}</datalist>
      {/snippet}
    </FormField>
    <div class="flex min-h-9 items-center justify-between gap-4">
      <Label for="wake-on">On</Label>
      <Switch id="wake-on" checked={on} onCheckedChange={(next) => (on = Boolean(next))} />
    </div>
    <div class="space-y-3">
      <div class="flex min-h-9 items-center justify-between gap-4">
        <span class="flex items-center gap-1.5">
          <Label for="wake-persistent">Carry on after a crash</Label>
          <InfoTip label="About carrying on" class="-my-1 min-h-7 min-w-7 justify-center text-muted-foreground hover:text-foreground">
            <Info class="h-3.5 w-3.5" aria-hidden="true" />
            {#snippet content()}
              <div class="space-y-2">
                <p>The same session goes on after a crash, when it hangs, or when the provider refused it for a while.</p>
                <p>Needs an agent with a known session on a host that keeps agents running. Work done before the crash may happen twice.</p>
              </div>
            {/snippet}
          </InfoTip>
        </span>
        <Switch id="wake-persistent" checked={persistent} onCheckedChange={(next) => (persistent = Boolean(next))} />
      </div>
      {#if persistent}
        <div class="space-y-1.5">
          <Label for="wake-patience">It hangs after this long without progress</Label>
          <div class="flex items-center gap-2">
            <Input id="wake-patience" type="number" inputmode="numeric" min={1} class="w-24" bind:value={patience} aria-invalid={missing.patience ? true : undefined} aria-describedby={missing.patience ? "wake-patience-error" : undefined} />
            <SimpleSelect class="w-32" aria-label="Unit of the time without progress" options={[...(startUnit === "seconds" ? [{ value: "seconds", label: "seconds" }] : []), { value: "minutes", label: "minutes" }, { value: "hours", label: "hours" }]} value={unit} onValueChange={(next) => (unit = next as Unit)} />
          </div>
          {#if missing.patience}<p id="wake-patience-error" class="text-body-sm text-destructive">{missing.patience}</p>{/if}
        </div>
        <FormField id="wake-attempts" label="Give up after" hint="Then it stops until you turn it on again.">
          {#snippet children(f)}<div class="flex items-center gap-2"><Input id="wake-attempts" type="number" inputmode="numeric" min={1} max={10_000} class="w-24" placeholder="Never" bind:value={attempts} aria-describedby={f.describedBy} /><span class="text-body text-muted-foreground" aria-hidden="true">restarts</span></div>{/snippet}
        </FormField>
      {/if}
    </div>
  </MoreOptions>
</fieldset>
