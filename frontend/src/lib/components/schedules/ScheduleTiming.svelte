<script lang="ts">
  /** When a wake-up fires: set days at a set time, every so often, once, or a cron line for everything else. */
  import { SegmentedControl } from "#lib/components/page/index.ts";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import { cronWords, WEEK, type TimingDraft, type TimingProblem, type Unit, type WakeMode } from "./wake-timing";

  type Props = { draft: TimingDraft; problem?: TimingProblem; disabled?: boolean };
  let { draft = $bindable(), problem, disabled = false }: Props = $props();
  const MODES: { value: WakeMode; label: string }[] = [{ value: "days", label: "On days" }, { value: "every", label: "Every" }, { value: "once", label: "Once" }, { value: "cron", label: "Cron" }];
  const UNITS: { value: Unit; label: string }[] = [{ value: "minutes", label: "minutes" }, { value: "hours", label: "hours" }, { value: "days", label: "days" }];
  const wrong = (field: TimingProblem["field"]) => (problem?.field === field ? problem.text : undefined);
  const toggle = (day: number) => (draft.days = draft.days.includes(day) ? draft.days.filter((one) => one !== day) : [...draft.days, day]);
</script>

<div class="space-y-3">
  <div class="space-y-1.5">
    <p class="text-body font-medium" aria-hidden="true">When</p>
    <SegmentedControl label="When" options={MODES} value={draft.mode} onChange={(mode) => (draft.mode = mode)} compact {disabled} />
  </div>
  {#if draft.mode === "days"}
    <div class="flex flex-wrap items-start gap-x-4 gap-y-3">
      <div class="space-y-1.5">
        <div class="flex flex-wrap gap-1" role="group" aria-label="Days" aria-describedby={wrong("days") ? "wake-days-error" : undefined}>
          {#each WEEK as { day, name, short } (day)}
            {@const on = draft.days.includes(day)}
            <button type="button" {disabled} aria-pressed={on} title={name} onclick={() => toggle(day)}
              class={["grid h-9 w-9 place-items-center rounded-full text-body-sm font-medium outline-hidden transition-colors duration-operator focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:opacity-50 pointer-coarse:h-11 pointer-coarse:w-11", on ? "bg-primary text-primary-foreground" : "bg-secondary text-muted-foreground hover:text-foreground"]}>{short}</button>
          {/each}
        </div>
        {#if wrong("days")}<p id="wake-days-error" class="text-body-sm text-destructive">{wrong("days")}</p>{/if}
      </div>
      <div class="space-y-1.5">
        <div class="flex items-center gap-2">
          <span class="text-body text-muted-foreground" aria-hidden="true">at</span>
          <Input type="time" class="w-28" aria-label="Time" bind:value={draft.time} {disabled} aria-invalid={wrong("time") ? true : undefined} aria-describedby={wrong("time") ? "wake-time-error" : undefined} />
        </div>
        {#if wrong("time")}<p id="wake-time-error" class="text-body-sm text-destructive">{wrong("time")}</p>{/if}
      </div>
    </div>
  {:else if draft.mode === "every"}
    <div class="flex items-center gap-2">
      <Input type="number" inputmode="numeric" min={1} class="w-24" aria-label="How many" bind:value={draft.amount} {disabled} aria-invalid={wrong("amount") ? true : undefined} aria-describedby={wrong("amount") ? "wake-every-error" : undefined} />
      <SimpleSelect class="w-32" aria-label="Unit" options={UNITS} value={draft.unit} onValueChange={(unit) => (draft.unit = unit as Unit)} {disabled} />
    </div>
    {#if wrong("amount")}<p id="wake-every-error" class="text-body-sm text-destructive">{wrong("amount")}</p>{/if}
  {:else if draft.mode === "once"}
    <Input type="datetime-local" class="w-60 max-w-full" aria-label="Day and time" bind:value={draft.at} {disabled} aria-invalid={wrong("at") ? true : undefined} aria-describedby={wrong("at") ? "wake-once-error" : undefined} />
    {#if wrong("at")}<p id="wake-once-error" class="text-body-sm text-destructive">{wrong("at")}</p>{/if}
  {:else}
    <FormField id="wake-cron" label="Cron line" hint={cronWords(draft.cron) ?? "Minute, hour, day, month, weekday."} error={wrong("cron")}>
      {#snippet children(f)}<Input id="wake-cron" class="font-mono" bind:value={draft.cron} maxlength={120} spellcheck={false} autocomplete="off" {disabled} aria-invalid={f.invalid} aria-describedby={f.describedBy} />{/snippet}
    </FormField>
  {/if}
</div>
