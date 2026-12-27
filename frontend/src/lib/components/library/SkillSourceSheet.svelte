<script lang="ts">
  /** Skills from Matt Pocock's public repository: whether the fleet gets them, whether they update by themselves, how fresh they are. */
  import { createMutation, createQuery, useQueryClient } from "@tanstack/svelte-query";
  import ExternalLink from "@lucide/svelte/icons/external-link";
  import { MATTPOCOCK_REPOSITORY, mattPocockSkillsApi, mattPocockSkillsKeys, type SkillSourceState, type SkillSourceUpdate } from "#lib/api/skillSources.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { Fact, Facts, ReadOnly, rowReport, SettingsGroup, SettingsRow, StateBlock, Timestamp } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import { ConfirmGate, isConfirmCancelled } from "#lib/components/ui/confirm-gate.svelte.ts";
  import { Switch } from "#lib/components/ui/switch/index.ts";
  import * as Sheet from "#lib/components/ui/sheet/index.ts";

  let { open = $bindable() }: { open: boolean } = $props();

  const qc = useQueryClient();
  const query = createQuery(() => ({ queryKey: mattPocockSkillsKeys.source(), queryFn: () => mattPocockSkillsApi.get(), enabled: open }));
  const accept = (next: SkillSourceState) => {
    qc.setQueryData(mattPocockSkillsKeys.source(), next);
    void qc.invalidateQueries({ queryKey: mattPocockSkillsKeys.all });
  };
  const reload = () => void qc.invalidateQueries({ queryKey: mattPocockSkillsKeys.source() });
  const update = createMutation(() => ({ mutationFn: (payload: SkillSourceUpdate) => mattPocockSkillsApi.update(payload), onSuccess: accept, onError: reload }));
  const check = createMutation(() => ({ mutationFn: () => mattPocockSkillsApi.refresh(), onSuccess: accept, onError: reload }));

  const source = $derived(query.data);
  const canManage = $derived($authStore.authenticated && $authStore.can("content.manage"));
  const locked = $derived(!canManage || !source || query.isFetching || update.isPending || check.isPending);
  const row = (field: keyof SkillSourceUpdate) => (update.variables?.[field] !== undefined ? rowReport(update, null, gate.open) : {});

  // Text from outside reaches every agent, so switching it on asks once; switching it off does not.
  const gate = new ConfirmGate<boolean>();
  function setEnabled(enabled: boolean) {
    if (!enabled) update.mutate({ enabled });
    else gate.ask(true).catch((error) => { if (!isConfirmCancelled(error)) throw error; });
  }
</script>

<Sheet.Root bind:open>
  <Sheet.Content side="right" class="w-full overflow-y-auto sm:max-w-lg">
    <Sheet.Header>
      <Sheet.Title>Import skills</Sheet.Title>
      <Sheet.Description>
        <a href={source?.repository ?? MATTPOCOCK_REPOSITORY} target="_blank" rel="noreferrer" class="inline-flex items-center gap-1.5 rounded-sm text-body outline-hidden transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring">Matt Pocock's skills on GitHub <ExternalLink class="h-3.5 w-3.5" aria-hidden="true" /></a>
      </Sheet.Description>
    </Sheet.Header>

    <div class="mt-4 space-y-6">
      {#if source && !canManage}<ReadOnly needs="content.manage" />{/if}
      {#if source?.last_error}<StateBlock state="error" message={`The last update failed: ${source.last_error}`} />{/if}

      <SettingsGroup title="Matt Pocock's skills" hideTitle loading={query.isLoading && "Loading the import"} failed={query.isError && !source ? { message: `Could not load the import: ${query.error.message}`, cause: query.error, onRetry: () => void query.refetch() } : null}>
        <SettingsRow label="Give them to the fleet" labelFor="mattpocock-skills-enabled" description="Every agent can use them; here they stay read only." {...row("enabled")}>
          {#snippet control()}<Switch id="mattpocock-skills-enabled" bind:checked={() => source?.enabled ?? false, () => {}} disabled={locked} onCheckedChange={setEnabled} />{/snippet}
        </SettingsRow>
        <SettingsRow label="Update by itself" labelFor="mattpocock-skills-auto-update" description={source?.enabled ? "New versions go live without asking." : "Needs the switch above."} {...row("auto_update")}>
          {#snippet control()}<Switch id="mattpocock-skills-auto-update" bind:checked={() => source?.auto_update ?? false, () => {}} disabled={locked || !source?.enabled} onCheckedChange={(auto_update) => update.mutate({ auto_update })} />{/snippet}
        </SettingsRow>
        <SettingsRow label="Last checked" pending={check.isPending} saved={check.isSuccess} error={check.isError ? check.error.message : null}>
          {#snippet note()}<p class="text-body-sm text-muted-foreground"><Timestamp value={source?.last_checked_at} fallback="Never" /></p>{/snippet}
          {#snippet control()}{#if source?.enabled && canManage}<Button variant="outline" size="sm" disabled={locked} onclick={() => check.mutate()}>Check now</Button>{/if}{/snippet}
        </SettingsRow>
      </SettingsGroup>

      {#if source}
        <Facts label="Imported version">
          <Fact label="Contents">{source.skill_count} skills, {source.file_count} files</Fact>
          <Fact label="Version" value={source.upstream_version} mono />
          <Fact label="Commit" mono><span title={source.revision ?? undefined}>{source.revision ? `${source.revision.slice(0, 12)} on ${source.ref}` : "—"}</span></Fact>
          <Fact label="Last update"><Timestamp value={source.last_synced_at} fallback="Never" /></Fact>
        </Facts>
      {/if}
    </div>
  </Sheet.Content>
</Sheet.Root>

<ConfirmDialog
  bind:open={gate.open}
  title="Give Matt Pocock's skills to the fleet?"
  description="Instructions written outside this fleet then reach every agent. Read the repository first."
  confirmLabel="Import skills"
  busy={gate.busy}
  error={gate.error}
  onConfirm={() => gate.confirm((enabled) => update.mutateAsync({ enabled }), "Could not import the skills")}
  onClose={() => gate.cancel()}
/>
