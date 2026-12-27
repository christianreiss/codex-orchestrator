<script lang="ts">
  /** One module switch of all projects. It saves at once and shows what is stored. */
  import { createMutation, createQuery, useQueryClient } from "@tanstack/svelte-query";
  import { notSaved, SettingsRow } from "#lib/components/page/index.ts";
  import { Switch } from "#lib/components/ui/switch/index.ts";
  import { readOnlyReason } from "#lib/auth/capabilities.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { PROJECT_MODULES, type ProjectModule } from "./project-modules.ts";

  let { module }: { module: ProjectModule } = $props();
  const spec = $derived(PROJECT_MODULES[module]);
  const qc = useQueryClient();
  const canManage = $derived($authStore.can("projects.manage"));

  const stored = createQuery(() => ({ queryKey: spec.key, queryFn: spec.load }));
  const change = createMutation(() => ({
    mutationFn: (enabled: boolean) => spec.save(enabled),
    onSuccess: (_answer, enabled) => qc.setQueryData(spec.key, (state: unknown) => ({ ...(state && typeof state === "object" ? state : {}), enabled })),
    onSettled: () => void qc.invalidateQueries({ queryKey: spec.key }),
  }));

  const enabled = $derived(stored.data?.enabled === true);
  const known = $derived(!!stored.data && !stored.isError);
  const error = $derived(stored.isError ? `${spec.unavailable}: ${stored.error.message}` : change.isError ? notSaved(change.error) : null);
</script>

<SettingsRow
  label={spec.label}
  labelFor={spec.id}
  description={!stored.data ? undefined : enabled ? spec.on(stored.data) : spec.off}
  pending={change.isPending}
  saved={change.isSuccess}
  {error}
  onRetry={stored.isError ? () => void stored.refetch() : () => change.mutate(change.variables!)}
  retryLabel={stored.isError ? spec.retry : undefined}
>
  {#snippet info()}<p>{spec.info}</p>{/snippet}
  {#snippet control()}
    <Switch id={spec.id} aria-label={spec.name} bind:checked={() => enabled, () => {}} disabled={!known || change.isPending || !canManage} title={canManage ? undefined : readOnlyReason("projects.manage")} onCheckedChange={(next) => change.mutate(next)} />
  {/snippet}
</SettingsRow>
