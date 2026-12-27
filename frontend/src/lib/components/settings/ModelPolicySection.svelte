<script lang="ts">
  /** Whether new sessions may still start a model that a newer one of its family replaces. */
  import { untrack } from 'svelte';
  import type { Engine } from '#lib/constants/engines.ts';
  import { modelPolicyQuery, modelPolicyMutation } from '#lib/api/model-policy.ts';
  import { rowReport, SettingsRow } from '#lib/components/page/index.ts';
  import { Switch } from '#lib/components/ui/switch/index.ts';
  import { CLAUDE_MODEL_OPTIONS, CODEX_MODELS, GROK_MODEL_OPTIONS, KIMI_MODEL_OPTIONS } from '#lib/constants/models.ts';
  import { authStore } from '#lib/stores/auth.ts';

  let { engine }: { engine: Engine } = $props();
  const stableEngine = untrack(() => engine);
  const query = modelPolicyQuery(stableEngine);
  const mutation = modelPolicyMutation(stableEngine);
  const names = new Map([...CODEX_MODELS, ...CLAUDE_MODEL_OPTIONS, ...GROK_MODEL_OPTIONS, ...KIMI_MODEL_OPTIONS].map((option) => [option.value, option.label]));
  const current = $derived((query.data?.latest_models ?? []).map((id) => names.get(id) ?? id));
</script>

{#snippet toggle()}
  <Switch id={`${stableEngine}-latest-models`} bind:checked={() => query.data?.latest_only ?? false, () => {}} aria-describedby={`${stableEngine}-latest-models-help`}
    disabled={query.isError || mutation.isPending || !$authStore.can('settings.manage')} onCheckedChange={(value) => mutation.mutate(value)} />
{/snippet}
<!-- No switch before the server has said how it stands: a disabled one would read as "off". -->
<SettingsRow id={`${stableEngine}-model-policy`} label="Only current models" labelFor={query.data ? `${stableEngine}-latest-models` : undefined}
  description="An older choice starts the newest model of its family." descriptionId={`${stableEngine}-latest-models-help`}
  control={query.data ? toggle : undefined} value={query.isPending ? 'Loading…' : 'Not available'} {...rowReport(mutation, query)}>
  {#snippet info()}
    {#if current.length}<p>Current: {current.join(', ')}.</p>{/if}
    <p>Applies to new sessions and API requests. Hosts follow with their next sync.</p>
  {/snippet}
</SettingsRow>
