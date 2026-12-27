<script lang="ts">
  import { createMutation, createQuery, useQueryClient } from '@tanstack/svelte-query';
  import { authStore } from '#lib/stores/auth.ts';
  import { api } from '#lib/api/client.ts';
  import { rowReport, SegmentedControl, SettingsGroup, SettingsRow } from '#lib/components/page/index.ts';
  import { Switch } from '#lib/components/ui/switch/index.ts';
  import { SimpleSelect } from '#lib/components/ui/select/index.ts';
  import { engineLabel } from '#lib/constants/engines.ts';
  import { useFleetEngines } from '#lib/engines/fleet-engines.ts';

  interface Settings { enabled: boolean; engine_order: string[]; concurrency: number; queue_limit: number; steps: number; timeout_seconds: number }
  // The server requires every engine once in the order. Only engines switched on
  // fleet-wide are shown and reordered; switched-off ones keep their stored
  // relative order at the end, out of sight.
  const fleet = useFleetEngines();
  const permutations = (items: readonly string[]): string[][] =>
    items.length <= 1 ? [[...items]] : items.flatMap((item, i) => permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [item, ...rest]));
  const split = $derived.by(() => {
    const stored = settings.data?.engine_order ?? [];
    return { on: stored.filter((engine) => $fleet.isEnabled(engine)), off: stored.filter((engine) => !$fleet.isEnabled(engine)) };
  });
  // The stored order in the same normalised form as the options, so it always matches one.
  const currentOrder = $derived([...split.on, ...split.off].join(','));
  const orders = $derived(permutations(split.on).map((order) => [...order, ...split.off].join(',')).map((order) => ({ value: order, label: arrow(order) })));
  const arrow = (order: string) => order.split(',').filter((engine) => $fleet.isEnabled(engine)).map((engine) => engineLabel(engine)).join(' → ');

  const qc = useQueryClient();
  const canManage = $derived($authStore.can('chatty.manage'));
  const settings = createQuery(() => ({ queryKey: ['chatty', 'settings'], queryFn: () => api.get<Settings>('/admin/chatty/settings'), enabled: canManage }));
  const save = createMutation<unknown, Error, Partial<Settings>>(() => ({
    mutationFn: (patch) => api.put('/admin/chatty/settings', { ...settings.data, ...patch }),
    onSettled: () => void qc.invalidateQueries({ queryKey: ['chatty'] }),
  }));
  /** Which row the last save belongs to: it alone reports it. */
  const changed = $derived(Object.keys(save.variables ?? {})[0]);
  /** A save locks the other rows, never its own: a disabled control would lose the focus. */
  const locked = (key: keyof Settings) => !canManage || !settings.isSuccess || (save.isPending && changed !== key);
  const report = (key: keyof Settings) => (changed === key ? rowReport(save) : {});
</script>

<SettingsGroup id="chatty" title="Chatty" description="The assistant in this console, for owners and admins."
  loading={canManage && settings.isPending && 'Loading Chatty settings'}
  failed={canManage && settings.isError && !settings.data && { message: 'Could not load Chatty settings.', cause: settings.error, onRetry: () => void settings.refetch() }}
>
  {#if !canManage}
    <!-- Reading needs the same capability as changing, so this role sees no state at all. -->
    <SettingsRow label="Chatty in the console" value="No access">
      {#snippet note()}<p class="text-body-sm text-muted-foreground">Seeing this needs <code class="font-mono text-caption">chatty.manage</code>.</p>{/snippet}
    </SettingsRow>
  {:else if settings.data}
    <SettingsRow label="Chatty in the console" labelFor="chatty-enabled" descriptionId="chatty-enabled-help" description="Off stops a running answer. Conversations are kept." {...report('enabled')}>
      {#snippet control()}
        <!-- The switch shows what the server says: it moves once the save has succeeded. -->
        <Switch id="chatty-enabled" bind:checked={() => settings.data?.enabled ?? false, () => {}} disabled={locked('enabled')} aria-describedby="chatty-enabled-help" onCheckedChange={(enabled) => save.mutate({ enabled })} />
      {/snippet}
    </SettingsRow>
    <SettingsRow label="Automatic priority" labelFor="chatty-priority" descriptionId="chatty-priority-help" description="Which engine Chatty tries first when it chooses itself." {...report('engine_order')}>
      {#snippet control()}
        <SimpleSelect id="chatty-priority" class="max-w-[19rem]" aria-describedby="chatty-priority-help" value={currentOrder} disabled={locked('engine_order')} options={orders} onValueChange={(order) => { if (order && order !== currentOrder) save.mutate({ engine_order: order.split(',') }); }} />
      {/snippet}
    </SettingsRow>
    <SettingsRow label="Parallel requests" descriptionId="chatty-parallel-help" description="How many answers may run at the same time." {...report('concurrency')}>
      {#snippet control()}
        <SegmentedControl label="Parallel Chatty requests" value={String(settings.data.concurrency)} disabled={locked('concurrency')} options={[{ value: '1', label: '1' }, { value: '2', label: '2' }]} onChange={(value) => { if (Number(value) !== settings.data?.concurrency) save.mutate({ concurrency: Number(value) }); }} />
      {/snippet}
    </SettingsRow>
  {/if}
</SettingsGroup>
