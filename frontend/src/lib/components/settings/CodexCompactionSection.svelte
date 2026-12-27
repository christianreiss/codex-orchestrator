<script lang="ts">
  /** Codex's experimental background compaction, one switch over the stored config document. */
  import { createQuery, createMutation, useQueryClient } from "@tanstack/svelte-query";
  import { nativeSettingsApi, nativeSettingsKeys, type EngineConfig } from "#lib/api/nativeSettings.ts";
  import { rowReport, SettingsRow } from "#lib/components/page/index.ts";
  import { Switch } from "#lib/components/ui/switch/index.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { codexAsyncCompactionEnabled, setCodexAsyncCompaction } from "./codex-compaction";

  const qc = useQueryClient();
  const query = createQuery<EngineConfig>(() => ({
    queryKey: nativeSettingsKeys.config("codex"), queryFn: () => nativeSettingsApi.get("codex"),
    enabled: $authStore.can("content.read"),
  }));
  const mutation = createMutation(() => ({
    mutationFn: async (enabled: boolean) => {
      const latest = await nativeSettingsApi.get("codex");
      qc.setQueryData(nativeSettingsKeys.config("codex"), latest);
      const settings = setCodexAsyncCompaction(latest.settings ?? {}, enabled);
      const rendered = await nativeSettingsApi.render("codex", settings);
      return nativeSettingsApi.store("codex", rendered.settings, latest.sha256 ?? null, latest.revision);
    },
    onSuccess: (stored) => {
      qc.setQueryData(nativeSettingsKeys.config("codex"), stored);
      void qc.invalidateQueries({ queryKey: ["settings"] });
    },
  }));
  const enabled = $derived(codexAsyncCompactionEnabled(query.data?.settings ?? {}));
</script>

{#snippet toggle()}
  <Switch id="codex-async-compaction-toggle" bind:checked={() => enabled, () => {}} aria-describedby="codex-async-compaction-help" onCheckedChange={(next) => mutation.mutate(next)}
    disabled={!$authStore.can("content.manage") || query.isError || mutation.isPending} />
{/snippet}
<!-- No switch before the server has said how it stands: a disabled one would read as "off". `isLoading`, because without the right to read nothing is on its way. -->
<SettingsRow id="codex-async-compaction" label="Async compaction" description="Codex shortens a long conversation in the background." descriptionId="codex-async-compaction-help" labelFor={query.data ? "codex-async-compaction-toggle" : undefined}
  control={query.data ? toggle : undefined} value={query.isLoading ? "Loading…" : "Not available"} {...rowReport(mutation, query)}>
  {#snippet info()}
    <p>Experimental: Codex still marks it as under development and leaves it off.</p>
    <p>Needs Codex 0.163.0 or newer. Hosts follow with their next sync.</p>
  {/snippet}
</SettingsRow>
