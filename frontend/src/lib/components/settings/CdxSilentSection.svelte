<script lang="ts">
  /** Whether cdx starts without its start screen. */
  import { cdxSilentMutation, cdxSilentQuery } from "#lib/api/settings.ts";
  import { rowReport, SettingsRow } from "#lib/components/page/index.ts";
  import { Switch } from "#lib/components/ui/switch/index.ts";
  import { authStore } from "#lib/stores/auth.ts";

  const query = cdxSilentQuery();
  const mutation = cdxSilentMutation();
</script>

{#snippet toggle()}
  <Switch id="cdx-silent-toggle" bind:checked={() => query.data?.silent ?? false, () => {}} aria-describedby="cdx-silent-help" onCheckedChange={(silent) => mutation.mutate(silent)}
    disabled={!$authStore.can("settings.manage") || !query.isSuccess || mutation.isPending} />
{/snippet}
<!-- No switch before the server has said how it stands: a disabled one would read as "off". -->
<SettingsRow id="cdx-silent" label="Silent start" description="cdx shows no start screen and prints only errors." descriptionId="cdx-silent-help" labelFor={query.data ? "cdx-silent-toggle" : undefined}
  control={query.data ? toggle : undefined} value={query.isPending ? "Loading…" : "Not available"} {...rowReport(mutation, query)} />
