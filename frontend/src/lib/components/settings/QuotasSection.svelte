<script lang="ts">
  /** What happens when an account runs full: the fleet's limit, the hint at another engine, and each engine's warnings. */
  import { untrack } from "svelte";
  import { createQuery, useQueryClient } from "@tanstack/svelte-query";
  import { resolve } from "$app/paths";
  import { sharedDenial } from "#lib/api/access-denied.ts";
  import { quotaModeMutation, quotaModeQuery, quotaModeQueryKey } from "#lib/api/settings.ts";
  import type { QuotaAdviceSettings, QuotaModeValue } from "#lib/api/types.ts";
  import { DraftGuard, EditorForm, ReadGate, ReadOnly, SegmentedControl, SettingsGroup, SettingsRow, StateBlock } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import { Switch } from "#lib/components/ui/switch/index.ts";
  import { useFleetEngines } from "#lib/engines/fleet-engines.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import QuotaPolicyEditor, { quotaPolicyRead } from "./QuotaPolicyEditor.svelte";

  type Rules = { hard_fail: boolean; limit_percent: number; week_partition: "off" | "5" | "7"; advice: QuotaAdviceSettings };
  type Threshold = "high_usage_percent" | "projected_usage_percent" | "min_pressure_gap" | "max_age_minutes";
  const ADVICE: QuotaAdviceSettings = { mode: "ask", high_usage_percent: 85, projected_usage_percent: 100, min_pressure_gap: 20, max_age_minutes: 30, remember_day: true };
  const MODES = [{ value: "refuse", label: "Refuse new Codex sessions" }, { value: "warn", label: "Only warn" }];
  const WEEKS = [{ value: "off", label: "Not split" }, { value: "5", label: "Split into 5 days" }, { value: "7", label: "Split into 7 days" }];
  const SUGGEST: { value: QuotaAdviceSettings["mode"]; label: string }[] = [{ value: "ask", label: "Ask" }, { value: "hint", label: "Only a hint" }, { value: "off", label: "Off" }];
  const THRESHOLDS: { key: Threshold; id: string; label: string; min: number; max: number }[] = [
    { key: "high_usage_percent", id: "advice-high", label: "High usage (%)", min: 1, max: 100 },
    { key: "projected_usage_percent", id: "advice-projected", label: "High estimate at the reset (%)", min: 100, max: 500 },
    { key: "min_pressure_gap", id: "advice-gap", label: "Other engine lower by (points)", min: 1, max: 100 },
    { key: "max_age_minutes", id: "advice-age", label: "Reading no older than (minutes)", min: 1, max: 120 },
  ];

  // A switched-off engine has no row; its rules are kept for when it is on again.
  const fleet = useFleetEngines();
  const qc = useQueryClient();
  const query = quotaModeQuery();
  const refusal = $derived(sharedDenial([query]));
  const first = createQuery(() => quotaPolicyRead($fleet.enabled[0] ?? "codex"));
  const canManage = $derived($authStore.can("settings.manage"));
  const rulesOf = (data: QuotaModeValue): Rules => {
    const week = String(data.week_partition);
    return { hard_fail: data.hard_fail, limit_percent: data.limit_percent, week_partition: week === "5" || week === "7" ? week : "off", advice: { ...ADVICE, ...data.advice } };
  };
  const stored = $derived(query.data ? rulesOf(query.data) : null);

  // Every save sends the complete rules, so one at a time; `at` is the row that asked for it.
  type Row = "mode" | "limit" | "week" | "advice" | "remember";
  let at = $state<Row>("mode");
  let change: Partial<Rules> = {};
  const mutation = quotaModeMutation({
    onSuccess: (answer, sent) => {
      if (at === "limit") limitBase = limit;
      if (at === "advice") adviceBase = sign(advice);
      qc.setQueryData<QuotaModeValue>(quotaModeQueryKey, { ...(sent as Rules), ...answer });
    },
  });
  const locked = $derived(!canManage || mutation.isPending);
  function save(row: Row, next: Partial<Rules>) {
    if (!stored || locked) return;
    at = row;
    change = next;
    mutation.mutate({ ...stored, ...next });
  }
  /** What the rows show: a change on its way already counts. */
  const shown = $derived(mutation.isPending && mutation.variables ? (mutation.variables as Rules) : stored);
  const told = (row: Row) => ({
    pending: at === row && mutation.isPending,
    saved: at === row && mutation.isSuccess,
    error: at === row && mutation.isError ? `Not saved: ${mutation.error.message}` : null,
    onRetry: () => save(row, change),
  });
  const editor = (row: Row) => ({ pending: at === row && mutation.isPending, saved: at === row && mutation.isSuccess, error: at === row ? mutation.error : null, disabled: locked });

  let limit = $state(95);
  let limitBase = $state<number | null>(null);
  const limitDirty = $derived(limitBase !== null && limit !== limitBase);
  const limitValid = $derived(Number.isInteger(limit) && limit >= 50 && limit <= 100);
  let advice = $state<QuotaAdviceSettings>({ ...ADVICE });
  let adviceBase = $state("");
  const sign = (a: QuotaAdviceSettings) => JSON.stringify([a.mode, ...THRESHOLDS.map((item) => a[item.key])]);
  const adviceDirty = $derived(adviceBase !== "" && sign(advice) !== adviceBase);
  const wrong = (item: (typeof THRESHOLDS)[number]) => !(Number.isInteger(advice[item.key]) && advice[item.key] >= item.min && advice[item.key] <= item.max);
  function adoptLimit(rules: Rules) { limit = limitBase = rules.limit_percent; }
  function adoptAdvice(rules: Rules) { advice = { ...rules.advice }; adviceBase = sign(rules.advice); }
  $effect(() => {
    const rules = stored;
    if (rules) untrack(() => { if (!limitDirty) adoptLimit(rules); if (!adviceDirty) adoptAdvice(rules); });
  });
</script>

<DraftGuard dirty={limitDirty || adviceDirty} preserveOnSamePath />

{#if refusal}
  <StateBlock state="denied" capability={refusal.capability} />
{:else}
  <ReadGate what="the limits" reads={[query, first]}>
    <div class="space-y-8">
      {#if !canManage}<ReadOnly needs="settings.manage" />{/if}
      <SettingsGroup id="quotas" title="Limits" hideTitle loading={query.isPending && "Loading the limits"} rows={5}
        failed={query.isError && !stored && { message: "Could not load the limits.", cause: query.error, onRetry: () => void query.refetch(), retryLabel: "Retry limits" }}>
        {#if shown && stored}
          {#if query.isError}<div class="px-4 py-3"><StateBlock state="stale" cause={query.error} message="Could not refresh the limits: {query.error.message}" onRetry={() => void query.refetch()} retryLabel="Retry limits" /></div>{/if}
          <SettingsRow id="quota-limit" label="Limit" description="How full a quota window may get." value="{shown.limit_percent}%" dirty={limitDirty}>
            {#snippet info()}<p>An account's own reserve lowers it, never below 50%.</p>{/snippet}
            <EditorForm label="Limit" onSave={() => save("limit", { limit_percent: limit })} onReset={() => { adoptLimit(stored); mutation.reset(); }} dirty={limitDirty} valid={limitValid} conflict={limitDirty && stored.limit_percent !== limitBase} {...editor("limit")}>
              <div>
                <span class="flex items-center gap-2 text-body text-muted-foreground"><Input id="quota-limit-percent" class="w-20" type="number" min={50} max={100} step={1} value={Number.isNaN(limit) ? "" : limit} oninput={(event) => (limit = event.currentTarget.valueAsNumber)} disabled={locked} aria-label="Limit (%)" aria-invalid={!limitValid || undefined} aria-describedby={limitValid ? undefined : "quota-limit-error"} /> %</span>
                {#if !limitValid}<p id="quota-limit-error" class="mt-1.5 text-body-sm text-destructive">Enter a whole number from 50 to 100.</p>{/if}
              </div>
            </EditorForm>
          </SettingsRow>

          <SettingsRow label="Action at the limit" labelFor="quota-mode" {...told("mode")}>
            {#snippet info()}
              <p>Refusing stops Codex starts and requests to the gateways. Claude, Grok and Kimi hosts warn.</p>
              <p>VIP hosts are only warned.</p>
            {/snippet}
            {#snippet control()}<SimpleSelect id="quota-mode" value={shown.hard_fail ? "refuse" : "warn"} options={MODES} disabled={locked} onValueChange={(value) => save("mode", { hard_fail: value === "refuse" })} />{/snippet}
          </SettingsRow>

          <SettingsRow label="Weekly allowance" labelFor="quota-week-partition" description="Codex only: how much of the week one day may use." {...told("week")}>
            {#snippet info()}<p>Split, each day gets an equal part, counted from midnight UTC. The limit applies to that part too.</p>{/snippet}
            {#snippet control()}<SimpleSelect id="quota-week-partition" value={shown.week_partition} options={WEEKS} disabled={locked} onValueChange={(value) => save("week", { week_partition: value as Rules["week_partition"] })} />{/snippet}
          </SettingsRow>

          <SettingsRow id="quota-advice" label="Engine suggestion" value={SUGGEST.find((item) => item.value === shown.advice.mode)?.label} dirty={adviceDirty}
            description={shown.advice.mode === "off" ? undefined : `At ${shown.advice.high_usage_percent}% used, or on course for ${shown.advice.projected_usage_percent}% at the reset.`}>
            {#snippet info()}
              <p>When a session starts, engines that report their quota are compared. Ask offers the better one; automated starts only get a hint.</p>
              <p>A switch opens a new session.</p>
            {/snippet}
            <EditorForm label="Engine suggestion" onSave={() => save("advice", { advice: { ...advice, remember_day: stored.advice.remember_day } })} onReset={() => { adoptAdvice(stored); mutation.reset(); }}
              dirty={adviceDirty} valid={!THRESHOLDS.some(wrong)} conflict={adviceDirty && sign(stored.advice) !== adviceBase} {...editor("advice")}>
              <SegmentedControl label="How to suggest" value={advice.mode} options={SUGGEST} disabled={locked} onChange={(mode) => (advice.mode = mode)} />
              {#if advice.mode !== "off"}
                <div class="grid gap-x-8 gap-y-4 sm:grid-cols-2">
                  {#each THRESHOLDS as item (item.key)}
                    <FormField id={item.id} label={item.label} error={wrong(item) ? `Enter a whole number from ${item.min} to ${item.max}.` : undefined}>
                      {#snippet children(f)}<Input id={item.id} class="w-28" type="number" min={item.min} max={item.max} step={1} value={Number.isNaN(advice[item.key]) ? "" : advice[item.key]} oninput={(event) => (advice[item.key] = event.currentTarget.valueAsNumber)} disabled={locked} aria-invalid={f.invalid} aria-describedby={f.describedBy} />{/snippet}
                    </FormField>
                  {/each}
                </div>
                <p class="text-body-sm text-muted-foreground">100 points means one of the first two is reached. The suggested engine must be below that.</p>
              {/if}
            </EditorForm>
          </SettingsRow>

          {#if shown.advice.mode === "ask"}
            <SettingsRow label="Remembered choice" labelFor="advice-remember" description="Each command keeps its choice until midnight, on that computer." {...told("remember")}>
              {#snippet info()}<p><code class="font-mono text-caption">--quota-choice-reset</code> clears today's choices of all four commands.</p>{/snippet}
              {#snippet control()}<Switch id="advice-remember" checked={shown.advice.remember_day} disabled={locked} onCheckedChange={(on) => save("remember", { advice: { ...stored.advice, remember_day: on } })} />{/snippet}
            </SettingsRow>
          {/if}

          <SettingsRow label="How work is shared" description="Which account takes new work." value="Set per account" href="{resolve('accounts')}#account-policy" testId="limits-account-policy-link" />
        {/if}
      </SettingsGroup>

      <SettingsGroup id="quota-policy" title="Warnings and resuming" description="For every account of the engine, unless the account has its own.">
        {#each $fleet.enabled as engine (engine)}
          <QuotaPolicyEditor {engine} />
        {:else}
          <StateBlock state="empty" message="No engine is switched on">{#snippet action()}<Button variant="outline" size="sm" href={resolve("engines")}>Open Engines</Button>{/snippet}</StateBlock>
        {/each}
      </SettingsGroup>
    </div>
  </ReadGate>
{/if}
