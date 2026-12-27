<script lang="ts">
  import { createMutation, useQueryClient } from "@tanstack/svelte-query";
  import { api } from "#lib/api/client.ts";
  import { engineLabel } from "#lib/constants/engines.ts";
  import { rtkReadiness, type RtkEngine, type RtkPolicy } from "#lib/api/rtk.ts";
  import { Switch } from "#lib/components/ui/switch/index.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import { rowReport, SettingsRow, Timestamp } from "#lib/components/page/index.ts";
  import HostOverrideBadge from "#lib/components/policies/HostOverrideBadge.svelte";
  let { engine, policy, hostId, canManage, stale = false, overrideCount }: { engine: RtkEngine; policy: RtkPolicy; hostId?: string; canManage: boolean; stale?: boolean; overrideCount?: number | null } = $props();
  const qc = useQueryClient();
  const uid = $props.id();
  let reconciling = $state(false);
  const endpoint = $derived(hostId ? `/admin/hosts/${hostId}/rtk` : "/admin/rtk");
  const selected = $derived(policy.override === null ? "inherit" : policy.override ? "enabled" : "disabled");
  const save = createMutation(() => ({
    mutationFn: (enabled: boolean | null) => api.post<RtkPolicy>(`${endpoint}/${engine}`, { enabled }),
    onSettled: async () => {
      reconciling = true;
      try { await Promise.all([qc.invalidateQueries({ queryKey: ["settings", "rtk"] }), qc.invalidateQueries({ queryKey: ["hosts"] })]); }
      finally { reconciling = false; }
    },
  }));
  const description = $derived(!hostId && policy.adapter_mode === "hook" ? "Supported commands are condensed automatically." : undefined);
  const describedBy = $derived([description ? `${uid}-policy` : null, hostId ? `${uid}-report` : null, hostId && policy.observation?.error_code ? `${uid}-runtime-error` : null].filter(Boolean).join(" ") || undefined);
  let now = $state(Date.now());
  $effect(() => {
    if (!hostId) return;
    const timer = setInterval(() => { now = Date.now(); }, 30_000);
    return () => clearInterval(timer);
  });
  const report = $derived(rowReport(save));
  const disabled = $derived(!canManage || stale || save.isPending || reconciling || policy.assigned === false);
</script>
<SettingsRow
  {engine} testId="rtk-{engine}" label={engineLabel(engine)} descriptionId="{uid}-policy" {description}
  {...report} pending={save.isPending || reconciling} onRetry={stale ? undefined : report.onRetry}
>
  {#snippet note()}
    {#if hostId}
      <p id="{uid}-report" class="text-body-sm text-muted-foreground">{policy.enabled ? "On" : "Off"}, {policy.source === "host" ? "set for this host" : "as the fleet"} · {rtkReadiness(policy, now)}{#if policy.observation}, <Timestamp value={policy.observation.observed_at} />{#if policy.observation.rtk_version} · RTK {policy.observation.rtk_version}{/if}{:else if policy.enabled && policy.assigned !== false}. Run <code class="font-mono text-caption">cxx sync</code> on the host, then start a new session.{/if}</p>
      {#if policy.observation?.error_code}<p id="{uid}-runtime-error" class="break-words text-body-sm text-destructive">{policy.observation.error_code}. Run <code class="font-mono text-caption">cxx sync</code>, then <code class="font-mono text-caption">cxx rtk status</code> on this host.</p>{/if}
    {:else}
      <HostOverrideBadge count={overrideCount} noun="output-filtering rule" />
    {/if}
  {/snippet}
  {#snippet control()}
    {#if hostId}
      <SimpleSelect
        aria-describedby={describedBy} aria-label="{engine} output filtering" value={selected} {disabled}
        options={[{ value: "inherit", label: `Fleet default (${policy.fleet ? "on" : "off"})` }, { value: "enabled", label: "On" }, { value: "disabled", label: "Off" }]}
        onValueChange={(v) => save.mutate(v === "inherit" ? null : v === "enabled")}
      />
    {:else}
      <Switch bind:checked={() => policy.enabled, () => {}} onCheckedChange={(v) => save.mutate(v)} {disabled} aria-describedby={describedBy} aria-label="{engine} output filtering" />
    {/if}
  {/snippet}
</SettingsRow>
