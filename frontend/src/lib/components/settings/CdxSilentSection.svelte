<script lang="ts">
  /** Whether cdx starts without its start screen. */
  import { cdxSilentMutation, cdxSilentQuery } from "#lib/api/settings.ts";
  import { rowReport, SettingsRow } from "#lib/components/page/index.ts";
  import { Switch } from "#lib/components/ui/switch/index.ts";
  import { authStore } from "#lib/stores/auth.ts";

  const query = cdxSilentQuery();
  const mutation = cdxSilentMutation();
</script>

<SettingsRow id="cdx-silent" label="Silent start" description="cdx shows no start screen and prints only errors." descriptionId="cdx-silent-help" labelFor="cdx-silent-toggle" {...rowReport(mutation, query)}>
  {#snippet control()}
    <Switch id="cdx-silent-toggle" bind:checked={() => query.data?.silent ?? false, () => {}} aria-describedby="cdx-silent-help" onCheckedChange={(silent) => mutation.mutate(silent)}
      disabled={!$authStore.can("settings.manage") || !query.isSuccess || mutation.isPending} />
  {/snippet}
</SettingsRow>
