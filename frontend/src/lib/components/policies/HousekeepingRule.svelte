<script lang="ts">
  /** One engine's clean-up rule: its value in the row, its editor on demand. A stricter rule asks first. */
  import { untrack } from "svelte";
  import { createMutation, useQueryClient } from "@tanstack/svelte-query";
  import { api } from "#lib/api/client.ts";
  import { hostEngines, hostsListQuery } from "#lib/api/hosts.ts";
  import { DraftGuard, EditorForm, notSaved, SettingsRow } from "#lib/components/page/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { Switch } from "#lib/components/ui/switch/index.ts";
  import { ENGINE_META, type Engine } from "#lib/constants/engines.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import HostOverrideBadge from "./HostOverrideBadge.svelte";
  import { HOUSEKEEPING_KEY, housekeepingValue, type HousekeepingEffective, type HousekeepingPolicies, type HousekeepingPolicy } from "./housekeeping.ts";
  import { housekeepingNarrows } from "./shortening.ts";

  let { engine, policy, overrides }: { engine: Engine; policy: HousekeepingEffective; overrides: number | null } = $props();
  const uid = $props.id();
  const qc = useQueryClient();
  const label = $derived(ENGINE_META[engine].label);

  let enabled = $state(true);
  let retention = $state(30);
  let budget = $state(5);
  let minimum = $state(7);
  let baseline = $state("");
  const signature = (p: HousekeepingPolicy) => JSON.stringify([p.enabled, p.retention_days, p.max_bytes, p.min_age_days]);
  const draft = $derived<HousekeepingPolicy>({ enabled, retention_days: retention, max_bytes: Math.round(budget * 1024 ** 3), min_age_days: minimum });
  const dirty = $derived(baseline !== "" && signature(draft) !== baseline);
  const conflict = $derived(dirty && signature(policy) !== baseline);
  const valid = $derived(Number.isInteger(retention) && retention >= 1 && retention <= 3650 && Number.isInteger(minimum) && minimum >= 1 && minimum <= retention && Number.isFinite(budget) && budget >= 1 / 1024 && budget <= 1024);
  const canManage = $derived($authStore.can("settings.manage"));
  function adopt(p: HousekeepingPolicy) {
    enabled = p.enabled; retention = p.retention_days; budget = p.max_bytes / 1024 ** 3; minimum = p.min_age_days; baseline = signature(p);
  }
  $effect(() => { const p = policy; untrack(() => { if (!dirty) adopt(p); }); });

  const save = createMutation(() => ({
    mutationFn: (value: HousekeepingPolicy) => api.post<HousekeepingEffective>(`/admin/session-housekeeping/${engine}`, value),
    // The saved rule is the new baseline at once: an edit typed before the refetch lands stays a
    // draft instead of being overwritten by it (the refetch adopts only while nothing is edited).
    onSuccess: (saved, value) => {
      const stored = saved ?? { ...value, source: "fleet", override: null, fleet: value };
      qc.setQueryData<HousekeepingPolicies>(HOUSEKEEPING_KEY, (old) => (old ? { ...old, [engine]: { ...old[engine], ...stored } } : old));
      baseline = signature(stored as HousekeepingEffective);
    },
    onSettled: () => { void qc.invalidateQueries({ queryKey: HOUSEKEEPING_KEY }); },
  }));

  // Turning clean-up on or shrinking a limit deletes transcripts on the hosts (D-5). The server
  // cannot count host-local sessions, so the question names the hosts that follow this rule instead.
  const hostList = hostsListQuery();
  const following = $derived(hostList.data ? Math.max(0, (hostList.data.hosts ?? []).filter((host) => hostEngines(host).includes(engine)).length - (overrides ?? 0)) : null);
  let askOpen = $state(false);
  const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
  const consequence = $derived(`${following === null ? "Every host that follows this rule deletes" : `${plural(following, "host follows", "hosts follow")} this rule; ${following === 1 ? "it deletes" : "each deletes"}`} ${label} transcripts older than ${plural(retention, "day", "days")}, or beyond ${budget} GiB once they are ${plural(minimum, "day", "days")} old, at its next cleanup. Deleted transcripts cannot be restored. Hosts do not report how many sessions that is.`);
  function submit(): void {
    if (housekeepingNarrows(policy, draft)) { save.reset(); askOpen = true; return; }
    save.mutate(draft);
  }
</script>

<DraftGuard {dirty} preserveOnSamePath />
<SettingsRow id="session-housekeeping-{engine}" {engine} {label} value={housekeepingValue(policy)} {dirty}>
  {#snippet note()}<HostOverrideBadge count={overrides} noun={`${label} rule`} />{/snippet}
  <EditorForm label={`${label} session clean-up`} onSave={submit} onReset={() => { adopt(policy); save.reset(); }} {dirty} {valid} {conflict} disabled={!canManage} pending={save.isPending} saved={save.isSuccess} error={askOpen ? null : save.error}>
    <label class="flex w-fit items-center gap-2.5 text-body"><Switch checked={enabled} onCheckedChange={(value) => (enabled = value)} disabled={!canManage || save.isPending} />Delete old {label} sessions</label>
    {#if enabled}
      <div class="flex flex-wrap gap-x-6 gap-y-4">
        <FormField id="{uid}-days" label="Keep for (days)"><Input id="{uid}-days" class="w-28" type="number" min="1" max="3650" step="1" bind:value={retention} disabled={!canManage || save.isPending} required /></FormField>
        <FormField id="{uid}-size" label="At most (GiB)"><Input id="{uid}-size" class="w-28" type="number" min="0.0009765625" max="1024" step="any" bind:value={budget} disabled={!canManage || save.isPending} required /></FormField>
        <FormField id="{uid}-min" label="Never younger than (days)"><Input id="{uid}-min" class="w-28" type="number" min="1" max={retention} step="1" bind:value={minimum} disabled={!canManage || save.isPending} aria-describedby="{uid}-min-help" required /></FormField>
      </div>
      <p id="{uid}-min-help" class="text-body-sm text-muted-foreground">Per user on each host. The size limit deletes the oldest first, but nothing younger than the last value.</p>
    {/if}
    {#if !valid}<p role="alert" class="text-body-sm text-destructive">Enter whole days and a size. “Never younger than” must not exceed “Keep for”.</p>{/if}
  </EditorForm>
</SettingsRow>

<ConfirmDialog
  bind:open={askOpen}
  title={`Delete more ${label} sessions?`}
  description={consequence}
  confirmLabel="Save rule"
  busyLabel="Saving…"
  destructive
  busy={save.isPending}
  error={save.isError ? notSaved(save.error) : null}
  onConfirm={async () => {
    // The rule changed while the question was open: close it; the editor names the conflict.
    if (conflict) { askOpen = false; return; }
    await save.mutateAsync(draft);
    askOpen = false;
  }}
/>
