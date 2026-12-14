<script lang="ts">
  import { createQuery, createMutation, useQueryClient } from "@tanstack/svelte-query";
  import StateBlock from "#lib/components/page/StateBlock.svelte";
  import { api } from "#lib/api/client.ts";
  import { expectSpeechInput } from "#lib/api/answer-shape.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { Section } from "#lib/components/page/index.ts";
  import * as Select from "#lib/components/ui/select/index.ts";
  import { engineLabel } from "#lib/constants/engines.ts";
  import { useFleetEngines } from "#lib/engines/fleet-engines.ts";
  type Policy = { enabled: boolean; override: boolean | null; global: boolean; supported: boolean; activation: string | null; control: string };
  type Policies = { engines: Record<string, Policy> };
  // The response keeps every engine; only engines switched on fleet-wide get a row.
  const fleet = useFleetEngines();
  const engines = $derived($fleet.enabled);
  const qc = useQueryClient();
  const query = createQuery(() => ({ queryKey: ["settings", "speech-input"], queryFn: () => api.get<unknown>("/admin/speech-input").then(expectSpeechInput<Policies>) }));
  const save = createMutation(() => ({ mutationFn: ({ target, enabled }: { target: string; enabled: boolean | null }) => api.post<unknown>(`/admin/speech-input/${target}`, { enabled }).then(expectSpeechInput<Policies>), onSuccess: () => qc.invalidateQueries({ queryKey: ["settings", "speech-input"] }) }));
  const disabled = $derived(!$authStore.can("settings.manage") || save.isPending || query.isError);
  async function change(target: string, value: string) { try { await save.mutateAsync({ target, enabled: value === "inherit" ? null : value === "on" }); } catch { /* Inline error retains the current policy. */ } }
</script>
<Section id="speech-input" title="Speech input" description="Native CLI speech features. Defaults apply after host sync to new launches; enabling does not start recording.">
  {#if query.isPending}<StateBlock state="loading" rows={3} message="Loading speech input" />{/if}
  {#if query.error}<StateBlock state={query.data ? "stale" : "error"} cause={query.error} message={`Could not load speech input: ${query.error.message}.`} onRetry={() => void query.refetch()} retryLabel="Retry speech input" />{/if}
  {#if save.error}<p role="alert">Could not save speech input: {save.error.message}</p>{/if}
  {#if query.data}
    <div class="divide-y border-y">
      {#each ["global", ...engines] as target}
        {@const policy = query.data.engines[target === "global" ? "codex" : target]}
        <!-- An engine the answer does not report has no row; the global row's Codex entry is checked on load. -->
        {#if policy}
        {@const value = target === "global" ? (policy.global ? "on" : "off") : policy.override === null ? "inherit" : policy.override ? "on" : "off"}
        <!-- A setting that nothing reads for this engine is explained, not offered. -->
        {@const settable = target === "global" || (policy.supported && policy.control !== "unavailable")}
        <div class="flex flex-wrap items-center justify-between gap-3 py-3">
          <div><h3 id={`speech-${target}`} class="text-body font-semibold">{target === "global" ? "Global default" : engineLabel(target)}</h3>
            {#if target === "global"}<p class="text-body-sm text-muted-foreground">Applies to Claude and Grok.</p>
            {:else if !policy.supported}<p class="text-body-sm text-muted-foreground">Not supported by {engineLabel(target)}.</p>
            {:else if policy.control === "unavailable"}<p class="text-body-sm text-muted-foreground">Cannot be set centrally in this CLI version.{target === "codex" ? " Voice conversation stays available through /voice." : ""}</p>
            {:else}<p class="text-body-sm text-muted-foreground">Requested: {policy.enabled ? "On" : "Off"}. {target === "grok" ? "Controls the dictation shortcut; /voice remains available when off." : "Dictation via /voice hold. Requires a Claude.ai account and local microphone."}</p>{/if}
          </div>
          {#if settable}
          <Select.Root type="single" {value} {disabled} onValueChange={(v) => { if (v) void change(target, v); }}>
            <Select.Trigger class="w-40" aria-labelledby={`speech-${target}`}>{value === "inherit" ? "Inherit" : value === "on" ? "On" : "Off"}</Select.Trigger>
            <Select.Content>{#if target !== "global"}<Select.Item value="inherit">Inherit</Select.Item>{/if}<Select.Item value="on">On</Select.Item><Select.Item value="off">Off</Select.Item></Select.Content>
          </Select.Root>
          {/if}
        </div>
        {/if}
      {/each}
    </div>
  {/if}
</Section>
