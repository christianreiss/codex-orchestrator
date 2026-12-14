<script lang="ts">
  import SettingRow from "./SettingRow.svelte";
  import { apiStateMutation, apiStateQuery } from "#lib/api/settings.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { missingCapabilityReason } from "#lib/auth/capabilities.ts";

  type Props = { bordered?: boolean };
  let { bordered = true }: Props = $props();

  const query = apiStateQuery();
  const mutation = apiStateMutation();
  const data = $derived(query.data);
  const canManage = $derived($authStore.can("settings.manage"));

  const description = $derived.by(() => {
    const base = "Master kill-switch for all orchestrator API traffic.";
    if (query.isPending) return `${base} Loading current state…`;
    if (query.isError) return `${base} Failed to load: ${query.error?.message ?? "unknown"}`;
    const state = data?.disabled
      ? `${base} Disabled — every engine endpoint returns 503 except admin CLI auth.`
      : `${base} Currently enabled.`;
    return canManage ? state : `${state} ${missingCapabilityReason("settings.manage")}`;
  });
</script>

<SettingRow
  id="api-state"
  {bordered}
  label="Disable all API traffic"
  {description}
  checked={data?.disabled ?? false}
  disabled={query.isPending || query.isError || !canManage}
  onCheckedChange={(value) => mutation.mutateAsync(value)}
/>
