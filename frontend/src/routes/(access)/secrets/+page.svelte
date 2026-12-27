<script lang="ts">
  /** Secrets: the credentials agents read over MCP. A value is only on screen after somebody asked for it. */
  import { createMutation, createQuery, useQueryClient } from "@tanstack/svelte-query";
  import { toast } from "svelte-sonner";
  import Plus from "@lucide/svelte/icons/plus";
  import { loadFailure } from "#lib/api/access-denied.ts";
  import { agentUsage, secretQueryKeys, secretsApi } from "#lib/api/secrets.ts";
  import type { AdminSecret, AdminSecretRevealResponse, AdminSecretsModuleState } from "#lib/api/types.ts";
  import { readOnlyReason } from "#lib/auth/capabilities.ts";
  import { Notice, PageShell, ReadOnly, StateBlock, Toolbar } from "#lib/components/page/index.ts";
  import SecretSheet from "#lib/components/secrets/SecretSheet.svelte";
  import SecretsTable from "#lib/components/secrets/SecretsTable.svelte";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { ReadonlyCodeBlock } from "#lib/components/ui/code-block/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import { ConfirmGate, isConfirmCancelled } from "#lib/components/ui/confirm-gate.svelte.ts";
  import * as Dialog from "#lib/components/ui/dialog/index.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { UrlFilters } from "#lib/utils/url-filters.svelte.ts";

  const qc = useQueryClient();
  const canManage = $derived($authStore.can("secrets.manage"));
  const canReveal = $derived($authStore.can("secrets.reveal"));

  /* The store's switch: off ends every agent's access at once, so it asks; on is one click. */
  const stateKey = secretQueryKeys.state();
  const store = createQuery(() => ({ queryKey: stateKey, queryFn: () => secretsApi.getState() }));
  const toggle = createMutation<AdminSecretsModuleState, Error, boolean, { previous?: AdminSecretsModuleState }>(() => ({
    mutationFn: (next) => secretsApi.setState(next),
    onMutate: async (next) => {
      await qc.cancelQueries({ queryKey: stateKey });
      const previous = qc.getQueryData<AdminSecretsModuleState>(stateKey);
      qc.setQueryData<AdminSecretsModuleState>(stateKey, (current) => (current ? { ...current, enabled: next } : current));
      return { previous };
    },
    onError: (_error, _next, context) => { if (context?.previous) qc.setQueryData(stateKey, context.previous); },
    onSuccess: (data) => toast.success(data.enabled ? "Secrets store is on; agents learn of it at their next sync" : "Secrets store is off"),
    onSettled: () => void qc.invalidateQueries({ queryKey: stateKey }),
  }));
  const offGate = new ConfirmGate<false>();
  function setEnabled(next: boolean) {
    if (next) return void toggle.mutate(true);
    offGate.ask(false).catch((error) => { if (!isConfirmCancelled(error)) throw error; });
  }

  /* The list */
  const query = createQuery(() => ({ queryKey: secretQueryKeys.list(), queryFn: () => secretsApi.list() }));
  const secrets = $derived(query.data ?? []);
  const filters = new UrlFilters({ q: "" });
  const q = $derived(filters.values.q.trim().toLowerCase());
  const shown = $derived(q ? secrets.filter((secret) => [secret.slug, secret.name, secret.description, ...secret.tags].some((text) => text?.toLowerCase().includes(q))) : secrets);

  /* One credential */
  let sheetOpen = $state(false);
  let opened = $state<AdminSecret | null>(null);
  function show(secret: AdminSecret | null) {
    opened = secret;
    sheetOpen = true;
  }
  let revealed = $state<AdminSecretRevealResponse | null>(null);
  const reveal = createMutation(() => ({ mutationFn: (secret: AdminSecret) => secretsApi.reveal(secret.id), onSuccess: (data) => { revealed = data; } }));
  let revoking = $state<AdminSecret | null>(null);
  let revokeOpen = $state(false);
  function askRevoke(secret: AdminSecret) {
    revoke.reset();
    revoking = secret;
    revokeOpen = true;
  }
  const revoke = createMutation(() => ({
    mutationFn: (secret: AdminSecret) => secretsApi.remove(secret.id),
    onSuccess: (_data, secret) => {
      toast.success(`${secret.name} is revoked`);
      revokeOpen = sheetOpen = false;
      void qc.invalidateQueries({ queryKey: secretQueryKeys.list() });
      void qc.invalidateQueries({ queryKey: stateKey });
    },
  }));
</script>

<PageShell
  title="Secrets"
  width="wide"
  inlineActions
  toggle={{
    label: "Fleet secrets store",
    checked: store.data?.enabled ?? false,
    disabled: !canManage || !store.data || store.isError || toggle.isPending,
    disabledReason: !canManage ? readOnlyReason("secrets.manage") : store.isError ? "Could not load whether it is on." : store.data ? undefined : "Checking the store…",
    hint: "Hosts tell their agents to look here before they ask a person.",
    onChange: setEnabled,
  }}
>
  {#snippet actions()}
    {#if canManage}<Button variant={store.data?.enabled === false ? "outline" : "default"} onclick={() => show(null)}><Plus class="h-4 w-4" aria-hidden="true" />New secret</Button>{/if}
  {/snippet}

  {#if !canManage && !query.isError}<ReadOnly needs="secrets.manage" />{/if}
  {#if store.isError && !query.isError}<StateBlock state={store.data ? "stale" : "error"} cause={store.error} message={`Could not load whether the store is on: ${store.error.message}`} onRetry={() => void store.refetch()} retryLabel="Retry store state" />{/if}
  {#if store.data && !store.data.enabled}
    <div role="status">
      <Notice title="The store is off" description="Agents get no secret until it is on again. What is stored stays.">
        {#snippet action()}{#if canManage}<Button variant="outline" size="sm" disabled={toggle.isPending} onclick={() => setEnabled(true)}>Turn on</Button>{/if}{/snippet}
      </Notice>
    </div>
  {/if}

  {#if query.isPending || secrets.length > 0 || q}<Toolbar bind:search={filters.values.q} searchPlaceholder="Search secrets" count={q ? `${shown.length} of ${secrets.length}` : undefined} />{/if}
  <SecretsTable
    secrets={shown}
    loading={query.isLoading}
    error={query.isError ? loadFailure(query.error, "Could not load secrets") : null}
    filtered={q !== ""}
    {canReveal}
    {canManage}
    onRetry={() => { void query.refetch(); if (store.isError) void store.refetch(); }}
    onClear={() => filters.clear()}
    onOpen={show}
    onReveal={(secret) => reveal.mutate(secret)}
    onRevoke={askRevoke}
  />
</PageShell>

<SecretSheet bind:open={sheetOpen} secret={opened} onReveal={(secret) => reveal.mutate(secret)} onRevoke={askRevoke} />

<!-- A dialog that has to be closed, not an unmasked cell: a credential must not stay on screen unnoticed. -->
<Dialog.Root open={revealed !== null} onOpenChange={(next) => { if (!next) revealed = null; }}>
  <Dialog.Content>
    {#if revealed}
      <Dialog.Header>
        <Dialog.Title class="[overflow-wrap:anywhere]">{revealed.secret.name}</Dialog.Title>
        <Dialog.Description>A live credential: anyone who sees your screen can read it.</Dialog.Description>
      </Dialog.Header>
      <ReadonlyCodeBlock label="Value" value={revealed.value} wrap rows={1} class="[&_pre]:break-all" />
      <p class="text-body-sm text-muted-foreground">Agents read it with <code class="font-mono text-caption">{agentUsage(revealed.secret.slug)}</code>; every read is logged.</p>
      <Dialog.Footer><Button onclick={() => (revealed = null)}>Done</Button></Dialog.Footer>
    {/if}
  </Dialog.Content>
</Dialog.Root>

<ConfirmDialog
  bind:open={revokeOpen}
  title={`Revoke ${revoking?.name ?? "this secret"}?`}
  description="The value is gone and agents are refused from their next read on. What an agent has already read stays in its transcript. The slug can be stored again later."
  confirmLabel="Revoke secret"
  requireText={revoking?.slug}
  requireTextLabel="Type its slug to confirm"
  destructive
  busy={revoke.isPending}
  error={revoke.error?.message ?? null}
  onConfirm={() => { if (revoking) revoke.mutate(revoking); }}
/>

<ConfirmDialog
  bind:open={offGate.open}
  title="Turn off the secrets store?"
  description="Every host is refused at once, so agent work that needs a stored credential fails. The secrets stay stored; turning the store back on is one click."
  confirmLabel="Turn off secrets store"
  busyLabel="Turning off…"
  destructive
  busy={offGate.busy}
  error={offGate.error}
  onConfirm={() => offGate.confirm(() => toggle.mutateAsync(false), "Could not turn off the secrets store")}
  onClose={() => offGate.cancel()}
/>
