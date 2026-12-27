<script lang="ts">
  /** One engine's cleanup rule on this host: as the fleet, or its own values. */
  import { untrack } from "svelte";
  import { createMutation, useQueryClient } from "@tanstack/svelte-query";
  import { api } from "#lib/api/client.ts";
  import { DraftGuard, EditorForm, SettingsRow, Timestamp } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { Switch } from "#lib/components/ui/switch/index.ts";
  import { housekeepingValue } from "#lib/components/policies/housekeeping.ts";
  import { engineLabel, type Engine } from "#lib/constants/engines.ts";
  import { describeRun, type EffectiveHousekeeping, type HousekeepingReport, type HousekeepingRule } from "./housekeeping";

  let { id, engine, policy, report, disabled }: { id: string; engine: Engine; policy: EffectiveHousekeeping; report?: HousekeepingReport | null; disabled: boolean } = $props();
  const uid = $props.id();
  const qc = useQueryClient();
  const label = $derived(engineLabel(engine));
  const own = $derived(policy.source === "host");
  const run = $derived(describeRun(report));

  let open = $state(false);
  let enabled = $state(true);
  let retention = $state(30);
  let budget = $state(5);
  let minimum = $state(7);
  let baseline = $state("");
  const signature = (p: HousekeepingRule) => JSON.stringify([p.enabled, p.retention_days, p.max_bytes, p.min_age_days]);
  const draft = $derived<HousekeepingRule>({ enabled, retention_days: retention, max_bytes: Math.round(budget * 1024 ** 3), min_age_days: minimum });
  const dirty = $derived(baseline !== "" && signature(draft) !== baseline);
  const conflict = $derived(dirty && signature(policy) !== baseline);
  const valid = $derived(Number.isInteger(retention) && retention >= 1 && retention <= 3650 && Number.isInteger(minimum) && minimum >= 1 && minimum <= retention && Number.isFinite(budget) && budget >= 1 / 1024 && budget <= 1024);
  function adopt(p: HousekeepingRule): void { enabled = p.enabled; retention = p.retention_days; budget = p.max_bytes / 1024 ** 3; minimum = p.min_age_days; baseline = signature(p); }
  $effect(() => { const next = policy; untrack(() => { if (!dirty) adopt(next); }); });

  const save = createMutation(() => ({
    mutationFn: (body: HousekeepingRule | { inherit: true }) => api.post(`/admin/hosts/${id}/session-housekeeping/${engine}`, body),
    onSuccess: (_answer, body) => { baseline = "inherit" in body ? "" : signature(body); if ("inherit" in body) open = false; },
    onSettled: () => Promise.all([qc.invalidateQueries({ queryKey: ["hosts", id, "housekeeping"] }), qc.invalidateQueries({ queryKey: ["settings", "host-overrides"] })]),
  }));
  const locked = $derived(disabled || save.isPending);
</script>

<DraftGuard {dirty} preserveOnSamePath />
<SettingsRow bind:open testId="housekeeping-{engine}" {engine} {label} value="{housekeepingValue(policy)}{own ? ', only here' : ''}" {dirty}>
  {#snippet note()}{#if run}<p class="text-body-sm text-muted-foreground">{run.text}{#if run.at}, <Timestamp value={run.at} />{/if}</p>{/if}{/snippet}
  <EditorForm label="{label} cleanup on this host" saveLabel="Save for this host" onSave={() => save.mutate(draft)} onReset={() => { adopt(policy); save.reset(); }} {dirty} {valid} {conflict} {disabled} pending={save.isPending} saved={save.isSuccess} error={save.error}>
    <label class="flex w-fit items-center gap-2.5 text-body"><Switch checked={enabled} disabled={locked} onCheckedChange={(value) => (enabled = value)} />Delete old {label} sessions</label>
    {#if enabled}
      <div class="flex flex-wrap gap-x-6 gap-y-4">
        <FormField id="{uid}-days" label="Keep for (days)"><Input id="{uid}-days" class="w-28" type="number" min="1" max="3650" step="1" bind:value={retention} disabled={locked} required /></FormField>
        <FormField id="{uid}-size" label="At most (GiB)"><Input id="{uid}-size" class="w-28" type="number" min="0.0009765625" max="1024" step="any" bind:value={budget} disabled={locked} required /></FormField>
        <FormField id="{uid}-min" label="Never younger than (days)"><Input id="{uid}-min" class="w-28" type="number" min="1" max={retention} step="1" bind:value={minimum} disabled={locked} required /></FormField>
      </div>
    {/if}
    {#if !valid}<p role="alert" class="text-body-sm text-destructive">Enter whole days and a size. “Never younger than” must not exceed “Keep for”.</p>{/if}
    {#snippet more()}{#if own}<Button type="button" size="sm" variant="outline" disabled={locked} aria-label="{label}: follow the fleet again" onclick={() => save.mutate({ inherit: true })}>Follow the fleet</Button>{/if}{/snippet}
  </EditorForm>
</SettingsRow>
