<script lang="ts">
  import { DraftGuard, EditorForm, notSaved, SettingsRow } from "#lib/components/page/index.ts";
  import { untrack } from "svelte";
  import { createQuery, createMutation, useQueryClient } from "@tanstack/svelte-query";
  import { api } from "#lib/api/client.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import { inactivityShortens } from "./shortening.ts";
  import { policyTerm } from "./policy-terms.ts";

  type Values = { inactivity_window_days?: number };
  const kind = "prune-policy";
  const field = "inactivity_window_days" as const;
  const qc = useQueryClient();
  // settings.changed invalidates the existing settings query root.
  const queryKey = ["settings", kind];
  const query = createQuery<Values>(() => ({ queryKey, queryFn: () => api.get<Values>("/admin/prune-policy") }));
  let draft = $state<number | undefined>(undefined);
  let open = $state(false);
  let baseline = $state<string | null>(null);
  const signature = (days: number | null | undefined) => JSON.stringify(days ?? null);
  const dirty = $derived(baseline !== null && signature(draft) !== baseline);
  const conflict = $derived(dirty && !!query.data && signature(query.data[field]) !== baseline);
  // An untouched field (including a value the server did not report) shows no error.
  const invalid = $derived(dirty && (!Number.isInteger(draft) || Number(draft) < 0 || Number(draft) > 60));
  const stored = $derived(query.data?.[field]);
  const value = $derived(query.isPending ? "Loading…" : stored == null ? "Not available" : stored === 0 ? "Never" : `After ${stored} ${stored === 1 ? "day" : "days"}`);
  function adopt(data: Values) { draft = data[field]; baseline = signature(data[field]); }
  $effect(() => {
    const data = query.data;
    if (data) untrack(() => { if (baseline === null || !dirty) adopt(data); });
  });
  function accept(data: Values) {
    qc.setQueryData(queryKey, data);
    void qc.invalidateQueries({ queryKey: ["overview"] });
  }
  const saveMutation = createMutation<Values, Error, Values>(() => ({
    mutationFn: (value) => api.post<Values>(`/admin/${kind}`, { inactivity_days: value[field] }),
    onSuccess: (data) => { adopt(data); accept(data); },
    onSettled: () => { void qc.invalidateQueries({ queryKey }); },
  }));
  const busy = $derived(saveMutation.isPending);
  // A background refresh of data that is already loaded must not lock the control: the fleet
  // pushes `settings.changed` often, and locking on every refetch makes the page flicker.
  const disabled = $derived(!$authStore.can("settings.manage") || !query.isSuccess || busy);
  function reset() { if (query.data) adopt(query.data); saveMutation.reset(); }
  // A shorter window (or turning it on) removes hosts at once: pruning also runs when the host list is read.
  // It asks first, with the hosts the server would remove (D-5); a longer window or 0 saves directly.
  type Preview = { would_remove: number; hosts: Array<{ id: number; fqdn: string; last_contact_at: string | null }> };
  let ask = $state<{ days: number; preview: Preview } | null>(null);
  let askOpen = $state(false);
  let previewing = $state(false);
  let previewError = $state<string | null>(null);
  async function save() {
    if (disabled || invalid || !dirty || conflict) return;
    const next = Number(draft);
    if (!inactivityShortens(stored ?? 0, next)) return void saveMutation.mutate({ ...query.data, [field]: next });
    previewError = null;
    previewing = true;
    try {
      const preview = await api.post<Preview>(`/admin/${kind}/preview`, { inactivity_days: next });
      if (!Number.isInteger(preview?.would_remove) || !Array.isArray(preview.hosts)) throw new Error("the server sent no host count");
      ask = { days: next, preview };
      saveMutation.reset();
      askOpen = true;
    } catch (err) {
      previewError = `Could not count the hosts this would remove, so nothing was saved: ${(err instanceof Error && err.message) || "the server returned no reason"}`;
    } finally {
      previewing = false;
    }
  }
  async function confirmShorter(): Promise<void> {
    await saveMutation.mutateAsync({ ...query.data, [field]: Number(draft) });
    askOpen = false;
  }
  const removeCount = $derived(ask?.preview.would_remove ?? 0);
</script>
<DraftGuard {dirty} preserveOnSamePath />
<SettingsRow
  id={kind} label="Removal of inactive hosts" description="Hosts that have not checked in for this long leave the fleet."
  {value} {dirty} bind:open
  error={query.isError ? `Could not load this rule: ${query.error.message}` : null} onRetry={() => void query.refetch()} retryLabel="Retry inactive host rule"
>
  {#snippet info()}
    <p>A removed host must be registered again to come back.</p>
    <p>Temporary hosts still end at their own time, and a host that was never set up still goes after 30 minutes.</p>
    <p class="text-muted-foreground">Also called {policyTerm(kind)}.</p>
  {/snippet}
  {#if query.data}
    <EditorForm
      label="Inactive host rule" onSave={() => void save()} onReset={reset} {dirty} valid={!invalid} {conflict} disabled={disabled || previewing}
      pending={saveMutation.isPending} saved={saveMutation.isSuccess} error={askOpen ? null : saveMutation.error} saveLabel={previewing ? "Counting hosts…" : "Save"}
    >
      <FormField id="{kind}-days" label="Days without contact" hint="0 to 60. 0 keeps every host." error={invalid ? "Enter a whole number from 0 to 60." : undefined}>
        {#snippet children(f)}<Input class="w-28" id="{kind}-days" type="number" min={0} max={60} step={1} bind:value={draft} {disabled} aria-invalid={f.invalid} aria-describedby={f.describedBy} oninput={() => saveMutation.reset()} />{/snippet}
      </FormField>
      {#if previewError}<p role="alert" class="text-body-sm text-destructive">{previewError}</p>{/if}
    </EditorForm>
  {/if}
</SettingsRow>

<ConfirmDialog
  bind:open={askOpen}
  title={`Remove hosts after ${ask?.days ?? 0} ${ask?.days === 1 ? "day" : "days"}?`}
  description={removeCount === 0
    ? "No host would be removed now. From now on a host goes once it has not checked in for this long, and must be registered again to return."
    : `${removeCount} ${removeCount === 1 ? "host has" : "hosts have"} not checked in for that long and ${removeCount === 1 ? "is" : "are"} removed right away. ${removeCount === 1 ? "It" : "They"} must be registered again to return.`}
  confirmLabel={removeCount === 0 ? "Save inactive host rule" : `Remove ${removeCount} ${removeCount === 1 ? "host" : "hosts"} and save`}
  busyLabel="Saving…"
  destructive={removeCount > 0}
  busy={saveMutation.isPending}
  error={saveMutation.isError ? notSaved(saveMutation.error) : null}
  onConfirm={confirmShorter}
>
  {#if ask && ask.preview.hosts.length > 0}
    <ul class="max-h-48 overflow-y-auto rounded-md border text-body-sm" aria-label="Hosts that would be removed" data-testid="prune-preview-hosts">
      {#each ask.preview.hosts as host (host.id)}<li class="break-all px-3 py-1.5 font-mono">{host.fqdn}</li>{/each}
    </ul>
    {#if removeCount > ask.preview.hosts.length}<p class="text-caption text-muted-foreground">and {removeCount - ask.preview.hosts.length} more</p>{/if}
  {/if}
</ConfirmDialog>
