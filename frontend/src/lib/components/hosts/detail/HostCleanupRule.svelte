<script lang="ts">
  /** One engine's cleanup rule on this host: as the fleet, or its own values. */
  import { createMutation, useQueryClient } from "@tanstack/svelte-query";
  import { api } from "#lib/api/client.ts";
  import { EditorForm, SettingsRow, Timestamp } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { Switch } from "#lib/components/ui/switch/index.ts";
  import { housekeepingValue } from "#lib/components/policies/housekeeping.ts";
  import { engineLabel, type Engine } from "#lib/constants/engines.ts";
  import { describeRun, draftChanged, draftOf, ruleOf, sameRule, type CleanupDraft, type EffectiveHousekeeping, type HousekeepingReport, type HousekeepingRule } from "./housekeeping";

  type Props = {
    id: string; engine: Engine; policy: EffectiveHousekeeping; report?: HousekeepingReport | null; disabled: boolean;
    /** Held by the block around the rows, so closing that loses nothing. */
    draft?: CleanupDraft;
  };
  let { id, engine, policy, report, disabled, draft = $bindable() }: Props = $props();
  const uid = $props.id();
  const qc = useQueryClient();
  const label = $derived(engineLabel(engine));
  const own = $derived(policy.source === "host");
  const run = $derived(describeRun(report));

  let open = $state(false);
  // The stored rule until somebody changes it, so a refresh shows by itself.
  const form = $derived(draft && draftChanged(draft) ? draft : draftOf(policy));
  const dirty = $derived(draftChanged(draft));
  const conflict = $derived(dirty && !sameRule(policy, form.base));
  const valid = $derived(Number.isInteger(form.days) && form.days >= 1 && form.days <= 3650 && Number.isInteger(form.minimum) && form.minimum >= 1 && form.minimum <= form.days && Number.isFinite(form.gib) && form.gib >= 1 / 1024 && form.gib <= 1024);
  const edit = (change: Partial<CleanupDraft>) => { draft = { ...form, ...change }; };

  const save = createMutation(() => ({
    mutationFn: (body: HousekeepingRule | { inherit: true }) => api.post(`/admin/hosts/${id}/session-housekeeping/${engine}`, body),
    onSettled: async (_answer: unknown, error: Error | null, body: HousekeepingRule | { inherit: true }) => {
      await Promise.all([qc.invalidateQueries({ queryKey: ["hosts", id, "housekeeping"] }), qc.invalidateQueries({ queryKey: ["settings", "host-overrides"] })]);
      if (error) return;
      // Only now, with the stored rule read again: the old one never shows in between.
      draft = undefined;
      if ("inherit" in body) open = false;
    },
  }));
  const locked = $derived(disabled || save.isPending);
</script>

<SettingsRow bind:open testId="housekeeping-{engine}" {engine} {label} value="{housekeepingValue(policy)}{own ? ', only here' : ''}" {dirty}>
  {#snippet note()}{#if run}<p class="text-body-sm text-muted-foreground">{run.text}{#if run.at}, <Timestamp value={run.at} />{/if}</p>{/if}{/snippet}
  <EditorForm label="{label} cleanup on this host" saveLabel="Save for this host" onSave={() => save.mutate(ruleOf(form))} onReset={() => { draft = undefined; save.reset(); }} {dirty} {valid} {conflict} {disabled} pending={save.isPending} saved={save.isSuccess} error={save.error}>
    <label class="flex w-fit items-center gap-2.5 text-body"><Switch checked={form.enabled} disabled={locked} onCheckedChange={(enabled) => edit({ enabled })} />Delete old {label} sessions</label>
    {#if form.enabled}
      <div class="flex flex-wrap gap-x-6 gap-y-4">
        <FormField id="{uid}-days" label="Keep for (days)"><Input id="{uid}-days" class="w-28" type="number" min="1" max="3650" step="1" bind:value={() => form.days, (days) => edit({ days })} disabled={locked} required /></FormField>
        <FormField id="{uid}-size" label="At most (GiB)"><Input id="{uid}-size" class="w-28" type="number" min="0.0009765625" max="1024" step="any" bind:value={() => form.gib, (gib) => edit({ gib })} disabled={locked} required /></FormField>
        <FormField id="{uid}-min" label="Never younger than (days)"><Input id="{uid}-min" class="w-28" type="number" min="1" max={form.days} step="1" bind:value={() => form.minimum, (minimum) => edit({ minimum })} disabled={locked} required /></FormField>
      </div>
    {/if}
    {#if !valid}<p role="alert" class="text-body-sm text-destructive">Enter whole days and a size. “Never younger than” must not exceed “Keep for”.</p>{/if}
    {#snippet more()}{#if own}<Button type="button" size="sm" variant="outline" disabled={locked} aria-label="{label}: follow the fleet again" onclick={() => save.mutate({ inherit: true })}>Follow the fleet</Button>{/if}{/snippet}
  </EditorForm>
</SettingsRow>
