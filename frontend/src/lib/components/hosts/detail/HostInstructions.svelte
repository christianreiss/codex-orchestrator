<script lang="ts">
  /** Extra rules for the agents of this host, added after the fleet's document. Saved explicitly: a half-typed sentence must never reach a host. */
  import { untrack } from "svelte";
  import { useQueryClient } from "@tanstack/svelte-query";
  import { DraftGuard, EditorForm, ReadOnly, SettingsRow } from "#lib/components/page/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  import { createHostAgentsExtraMutation, hostAgentsExtraQuery } from "#lib/api/hosts.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { formatBytes } from "#lib/utils/format.ts";

  let { id, fqdn }: { id: string; fqdn: string } = $props();

  const query = $derived(hostAgentsExtraQuery(id));
  const save = createHostAgentsExtraMutation(useQueryClient());
  const canManage = $derived($authStore.can("hosts.manage"));

  let draft = $state("");
  let baseline = $state<string | null>(null);
  let seededFor: string | null = null;
  const stored = $derived(query.data?.content ?? "");
  const dirty = $derived(baseline !== null && draft !== baseline);
  const conflict = $derived(dirty && query.isSuccess && stored !== baseline);
  const limit = $derived(query.data?.max_bytes ?? 32768);
  const bytes = $derived(new TextEncoder().encode(draft.trim()).length);
  const tooLong = $derived(bytes > limit);
  let clearing = $state(false);

  function adopt(content: string | null): void { draft = content ?? ""; baseline = content ?? ""; }
  $effect(() => {
    const data = query.data;
    if (!data) return;
    untrack(() => { if (seededFor !== id || !dirty) { seededFor = id; adopt(data.content); } });
  });
  async function submit(content: string | null): Promise<void> {
    try { adopt((await save.mutateAsync({ id, content })).content); clearing = false; } catch { /* The editor (or the question) shows the failure; the draft stays. */ }
  }
  const change = () => { if (draft.trim() === "") { save.reset(); clearing = true; } else void submit(draft); };
</script>

<DraftGuard {dirty} />
<SettingsRow id="agent-instructions" label="Extra instructions" description="Rules that only apply to agents on this host." {dirty}
  value={query.isPending ? "Loading…" : !query.data ? "Not available" : stored ? formatBytes(query.data.size_bytes) : "None"}
  error={query.isError ? `Could not load agent instructions: ${query.error.message}` : null} onRetry={() => void query.refetch()} retryLabel="Retry agent instructions">
  {#snippet info()}<p>Added after the fleet's agent rules for every engine, with the host's next sync.</p>{/snippet}
  {#if query.data}
    {#if !canManage}<ReadOnly needs="hosts.manage" />{/if}
    <EditorForm label="Extra instructions for this host" onSave={change} onReset={() => { adopt(query.data?.content ?? null); save.reset(); }} {dirty} {conflict} valid={!tooLong} disabled={!canManage} pending={save.isPending} saved={save.isSuccess} error={clearing ? null : save.error}>
      <FormField id="host-agents-extra" label="Instructions" error={tooLong ? `Too long: ${bytes.toLocaleString()} of ${limit.toLocaleString()} bytes. Shorten the text to save.` : undefined}>
        <Textarea id="host-agents-extra" bind:value={draft} rows={8} class="font-mono text-body-sm" placeholder="Deploy only from the release branch on this host." disabled={!canManage || save.isPending} aria-invalid={tooLong ? "true" : undefined} aria-describedby={tooLong ? "host-agents-extra-error" : undefined} oninput={() => save.reset()} />
      </FormField>
    </EditorForm>
  {/if}
</SettingsRow>

<ConfirmDialog
  bind:open={clearing}
  title="Remove the instructions?"
  description="Agents on {fqdn} follow only the fleet's rules from their next sync. The text is not kept."
  confirmLabel="Remove instructions"
  busyLabel="Removing…"
  destructive
  busy={save.isPending}
  error={clearing && save.isError ? save.error.message : null}
  onConfirm={() => submit(null)}
  onClose={() => save.reset()}
/>
