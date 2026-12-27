<script lang="ts">
  /** Which fleet secrets agents on this host may use: all of them, or a list of names. Saved explicitly, since half a list must never apply. */
  import { untrack } from "svelte";
  import { useQueryClient } from "@tanstack/svelte-query";
  import { DraftGuard, EditorForm, ReadOnly, SegmentedControl, SettingsRow } from "#lib/components/page/index.ts";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  import { createHostSecretScopeMutation, hostSecretScopeQuery, parseSecretScopeDraft } from "#lib/api/hosts.ts";
  import { authStore } from "#lib/stores/auth.ts";

  let { id }: { id: string } = $props();

  const query = $derived(hostSecretScopeQuery(id));
  const save = createHostSecretScopeMutation(useQueryClient());
  const canManage = $derived($authStore.can("secrets.manage"));

  let mode = $state<"all" | "only">("all");
  let text = $state("");
  let baseline = $state<string | null>(null);
  let seededFor: string | null = null;
  const key = (m: string, entries: string[]) => (m === "all" ? "all" : `only:${entries.join("\n")}`);
  const entries = $derived(parseSecretScopeDraft(text));
  const dirty = $derived(baseline !== null && key(mode, entries) !== baseline);
  const storedKey = $derived(query.data ? key(query.data.scope === null ? "all" : "only", query.data.scope ?? []) : null);
  const conflict = $derived(dirty && storedKey !== null && storedKey !== baseline);
  const value = $derived.by(() => {
    if (query.isPending) return "Loading…";
    const scope = query.data?.scope;
    if (scope === undefined) return "Not available";
    return scope === null ? "All" : scope.length === 0 ? "None" : `${scope.length} listed`;
  });

  function adopt(scope: string[] | null): void {
    mode = scope === null ? "all" : "only";
    text = (scope ?? []).join("\n");
    baseline = key(mode, scope ?? []);
  }
  $effect(() => {
    const data = query.data;
    if (data?.scope === undefined) return;
    untrack(() => { if (seededFor !== id || !dirty) { seededFor = id; adopt(data.scope); } });
  });
  async function submit(): Promise<void> {
    try { adopt((await save.mutateAsync({ id, scope: mode === "all" ? null : entries })).scope); } catch { /* The editor shows the failure; the draft stays. */ }
  }
</script>

<DraftGuard {dirty} />
<SettingsRow id="host-secrets" label="Secrets" description="What agents here can read from the secret store." {value} {dirty}
  error={query.isError ? `Could not load the secret scope: ${query.error.message}` : null} onRetry={() => void query.refetch()} retryLabel="Retry secret scope">
  {#if query.data?.scope !== undefined}
    {#if !canManage}<ReadOnly needs="secrets.manage" />{/if}
    <EditorForm label="Secrets on this host" onSave={() => void submit()} onReset={() => { adopt(query.data?.scope ?? null); save.reset(); }} {dirty} {conflict} disabled={!canManage} pending={save.isPending} saved={save.isSuccess} error={save.error}>
      <SegmentedControl label="Secrets agents here can read" value={mode} disabled={!canManage || save.isPending} options={[{ value: "all", label: "All secrets" }, { value: "only", label: "Only these" }]} onChange={(next) => { mode = next as typeof mode; save.reset(); }} />
      {#if mode === "only"}
        <FormField id="host-secret-scope-entries" label="Names" hint="One per line. tower.* stands for every name that starts with tower.">
          <Textarea id="host-secret-scope-entries" bind:value={text} rows={4} class="max-w-md font-mono text-body-sm" placeholder="tower.recherche-token" disabled={!canManage || save.isPending} aria-describedby="host-secret-scope-entries-hint" oninput={() => save.reset()} />
        </FormField>
        {#if entries.length === 0}<p role="status" class="text-body-sm text-warning">Nothing listed: agents here cannot read any secret.</p>{/if}
      {/if}
    </EditorForm>
  {/if}
</SettingsRow>
