<script lang="ts">
  /**
   * One provider's tab of API keys (OpenAI keys, Anthropic keys, …): the real
   * provider API keys a gateway API spends while it is answered by a provider
   * API key. Not the gateway client keys of the Gateway keys tab, and never two
   * providers in one table. Built from `GET /admin/provider-keys` alone, which
   * carries each provider's surface, source, fallback, key order and counts, so
   * a viewer without `settings.read` sees it too.
   */
  import { createMutation, useQueryClient } from "@tanstack/svelte-query";
  import { toast } from "svelte-sonner";
  import { resolve } from "$app/paths";
  import Plus from "@lucide/svelte/icons/plus";
  import { StateBlock } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import ProviderKeyTable from "./ProviderKeyTable.svelte";
  import ProviderKeyDialog from "./ProviderKeyDialog.svelte";
  import CreditCorrectionDialog from "./CreditCorrectionDialog.svelte";
  import { displayOrder, failoverOrder, isUsable, keyErrorText, moveAmong, pinsClearedText, removalConsequence, VERIFICATION } from "./provider-key-model";
  import { providerKeysApi, providerKeysQuery, providerKeysQueryKey } from "#lib/api/provider-keys.ts";
  import { apiSurfacesQueryKey } from "#lib/api/settings.ts";
  import { ApiError } from "#lib/api/client.ts";
  import { errorText } from "#lib/api/access-denied.ts";
  import type { ProviderId, ProviderKey, ProviderKeyProvider, ProviderKeysValue } from "#lib/api/types.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { useFleetEngines } from "#lib/engines/fleet-engines.ts";
  import { engineLabel } from "#lib/constants/engines.ts";

  type Props = { provider: ProviderId };
  let { provider: providerId }: Props = $props();

  const qc = useQueryClient();
  const query = providerKeysQuery();
  const fleet = useFleetEngines();
  const canManage = $derived($authStore.can("keys.manage"));

  const data = $derived(query.data);
  const row = $derived(data?.providers.find((p) => p.provider === providerId) ?? null);
  // A switched-off engine is not part of the fleet (INT-1): its provider's keys are kept
  // server-side, and its tab says so instead of listing them.
  const engineOn = $derived(!row || $fleet.isEnabled(row.engine));
  const providers = $derived(row && engineOn ? [row] : []);
  const keysOf = (provider: ProviderId) => failoverOrder((data?.keys ?? []).filter((k) => k.provider === provider));
  const providerOf = (provider: string) => data?.providers.find((p) => p.provider === provider) ?? null;
  const storedHere = $derived(keysOf(providerId).length);

  let dialogOpen = $state(false);
  let editing = $state<ProviderKey | null>(null);
  let dialogProvider = $state<ProviderId | null>(null);
  let verifying = $state<Set<number>>(new Set());
  let busyProvider = $state<string | null>(null);
  let actionErrors = $state<Record<string, string | null>>({});
  let announcement = $state("");

  let creditTarget = $state<ProviderKey | null>(null);
  let creditOpen = $state(false);

  let deleteTarget = $state<ProviderKey | null>(null);
  let deleteOpen = $state(false);
  let deleteError = $state<string | null>(null);
  let pauseTarget = $state<ProviderKey | null>(null);
  let pauseOpen = $state(false);
  let pauseError = $state<string | null>(null);

  const deleteConsequence = $derived(deleteTarget ? consequence(deleteTarget) : null);
  const pauseConsequence = $derived(pauseTarget ? consequence(pauseTarget) : null);

  function consequence(key: ProviderKey) {
    const provider = providerOf(key.provider);
    return removalConsequence(key, keysOf(key.provider), {
      label: provider?.label ?? key.provider,
      base_path: provider?.base_path ?? null,
      source: provider?.source ?? "emulated",
      fallback: provider?.fallback ?? null,
      current_key_id: provider?.current_key_id ?? null,
      key_order: provider?.key_order,
    });
  }

  function describe(err: unknown, provider: ProviderKeyProvider | null): string {
    const error = err instanceof ApiError ? err : { message: err instanceof Error ? err.message : undefined };
    return keyErrorText(error, provider?.label ?? "provider", provider ? engineLabel(provider.engine) : "Its engine");
  }

  function refresh(): void {
    void qc.invalidateQueries({ queryKey: providerKeysQueryKey });
    void qc.invalidateQueries({ queryKey: apiSurfacesQueryKey });
  }

  function replace(records: ProviderKey[]): void {
    qc.setQueryData<ProviderKeysValue>(providerKeysQueryKey, (current) => {
      if (!current) return current;
      const byId = new Map(records.map((r) => [r.id, r]));
      return { ...current, keys: current.keys.map((k) => byId.get(k.id) ?? k) };
    });
  }

  function openCreate(provider: ProviderId | null = null): void {
    editing = null;
    dialogProvider = provider;
    dialogOpen = true;
  }

  function openEdit(key: ProviderKey): void {
    editing = key;
    dialogProvider = key.provider;
    dialogOpen = true;
  }

  async function verify(key: ProviderKey): Promise<void> {
    if (verifying.has(key.id)) return;
    verifying = new Set([...verifying, key.id]);
    actionErrors = { ...actionErrors, [key.provider]: null };
    try {
      const record = await providerKeysApi.verify(key.id);
      replace([record]);
      const verdict = VERIFICATION[record.verification_state].label;
      announcement = `${record.label}: ${verdict}${record.verification_reason ? `, ${record.verification_reason}` : ""}`;
      if (record.verification_state === "valid") toast.success(`${record.label} verified`);
      else toast.error(`${record.label}: ${verdict}`, { description: record.verification_reason ?? undefined });
    } catch (err) {
      const text = describe(err, providerOf(key.provider));
      actionErrors = { ...actionErrors, [key.provider]: `Could not verify ${key.label}. ${text}` };
      toast.error(`Could not verify ${key.label}`, { description: text });
    } finally {
      const next = new Set(verifying);
      next.delete(key.id);
      verifying = next;
      refresh();
    }
  }

  const stateMutation = createMutation<ProviderKey, Error, ProviderKey>(() => ({
    mutationFn: (key) => providerKeysApi.setState(key.id, key.state === "active" ? "paused" : "active"),
    onMutate: (key) => {
      busyProvider = key.provider;
      actionErrors = { ...actionErrors, [key.provider]: null };
    },
    onSuccess: (record) => {
      replace([record]);
      toast.success(record.state === "active" ? `${record.label} resumed` : `${record.label} paused`);
      pauseOpen = false;
      pauseTarget = null;
    },
    onError: (err, key) => {
      const text = describe(err, providerOf(key.provider));
      if (pauseOpen) pauseError = text;
      else actionErrors = { ...actionErrors, [key.provider]: `Could not ${key.state === "active" ? "pause" : "resume"} ${key.label}. ${text}` };
    },
    onSettled: () => {
      busyProvider = null;
      refresh();
    },
  }));

  function toggle(key: ProviderKey): void {
    // Pausing the last usable key of an API answered by a provider key stops it or hands it to the
    // subscription: say so first (INT-4).
    if (key.state === "active" && isUsable(key) && consequence(key).lastUsable && providerOf(key.provider)?.source === "upstream") {
      pauseError = null;
      pauseTarget = key;
      pauseOpen = true;
      return;
    }
    stateMutation.mutate(key);
  }

  const orderMutation = createMutation<{ keys: ProviderKey[] }, Error, { provider: ProviderId; ids: number[]; key: ProviderKey }>(() => ({
    mutationFn: ({ provider, ids }) => providerKeysApi.reorder(provider, ids),
    onMutate: ({ provider }) => {
      busyProvider = provider;
      actionErrors = { ...actionErrors, [provider]: null };
    },
    onSuccess: (result, { key }) => {
      replace(result.keys);
      const plain = displayOrder(result.keys).filter((k) => !k.credit);
      announcement = `${key.label} moved to position ${plain.findIndex((k) => k.id === key.id) + 1} of the keys without a credit`;
    },
    onError: (err, { provider }) => {
      actionErrors = { ...actionErrors, [provider]: `Could not change the order. ${describe(err, providerOf(provider))}` };
    },
    onSettled: () => {
      busyProvider = null;
      refresh();
    },
  }));

  function move(key: ProviderKey, delta: -1 | 1): void {
    const all = keysOf(key.provider);
    const plain = displayOrder(all).filter((k) => !k.credit).map((k) => k.id);
    const next = moveAmong(all.map((k) => k.id), plain, key.id, delta);
    if (next) orderMutation.mutate({ provider: key.provider, ids: next, key });
  }

  // Choosing or clearing the preferred key saves immediately (INT-3); the mark moves only on the server's answer.
  type Preference = { provider: ProviderId; key: ProviderKey | null; previous: ProviderKey | null };
  const useMutation = createMutation<{ provider: ProviderId; preferred_key_id: number | null }, Error, Preference>(() => ({
    mutationFn: ({ provider, key }) => providerKeysApi.setPreferred(provider, key?.id ?? null),
    onMutate: ({ provider }) => {
      busyProvider = provider;
      actionErrors = { ...actionErrors, [provider]: null };
    },
    onSuccess: (_result, { key, previous }) => {
      const text = key
        ? `${key.label} is now used first${key.credit ? " while its credit lasts" : ""}`
        : `${previous?.label ?? "The key"} is no longer used first; the normal order applies`;
      announcement = text;
      toast.success(text);
    },
    onError: (err, { provider, key, previous }) => {
      const what = key ? `Could not use ${key.label} first.` : `Could not stop using ${previous?.label ?? "the key"} first.`;
      actionErrors = { ...actionErrors, [provider]: `${what} ${describe(err, providerOf(provider))}` };
    },
    onSettled: () => {
      busyProvider = null;
      refresh();
    },
  }));

  const deleteMutation = createMutation<unknown, Error, ProviderKey>(() => ({
    mutationFn: (key) => providerKeysApi.remove(key.id),
    onMutate: (key) => {
      busyProvider = key.provider;
      deleteError = null;
    },
    onSuccess: (_data, key) => {
      qc.setQueryData<ProviderKeysValue>(providerKeysQueryKey, (current) => current && { ...current, keys: current.keys.filter((k) => k.id !== key.id) });
      toast.success(`${key.label} deleted`);
      deleteOpen = false;
      deleteTarget = null;
    },
    onError: (err, key) => {
      deleteError = describe(err, providerOf(key.provider));
    },
    onSettled: () => {
      busyProvider = null;
      refresh();
    },
  }));
</script>

<div class="space-y-6">
  <div class="flex flex-wrap items-start justify-between gap-3">
    <p class="max-w-prose text-body-sm text-muted-foreground">
      API keys of your {row?.label ?? "provider"} account. A gateway API spends them only while it is answered by a provider API key; they never leave this server.
      {#if row?.credit_supported}A key can carry the monthly API credit your plan includes; the bar shows what is left by this server's estimate.{/if}
    </p>
    {#if canManage && providers.length > 0}<Button onclick={() => openCreate(providerId)}><Plus class="h-4 w-4" />Add key</Button>{/if}
  </div>

  {#if !canManage}
    <p class="text-body-sm text-muted-foreground">Read-only: adding, changing, ordering and deleting provider keys requires the <code class="font-mono">keys.manage</code> capability.</p>
  {/if}
  <p class="sr-only" role="status" aria-live="polite">{announcement}</p>

  {#if query.isPending}
    <StateBlock state="loading" />
  {:else if query.isError && !data}
    <StateBlock state="error" cause={query.error} message={`Could not load provider keys: ${errorText(query.error)}`} onRetry={() => void query.refetch()} />
  {:else if data}
    {#if query.isError}
      <StateBlock state="error" cause={query.error} message={`Refresh failed. Showing previously loaded keys. ${errorText(query.error)}`} onRetry={() => void query.refetch()} />
    {/if}
    {#if !row}
      <StateBlock state="empty" message="Unknown provider" description="This server does not list this provider." />
    {:else if !engineOn}
      <StateBlock
        state="empty"
        message={`${engineLabel(row.engine)} is switched off`}
        description={`${row.label} keys belong to the ${engineLabel(row.engine)} engine, which is switched off fleet-wide, so none of them can be used.${storedHere ? ` ${storedHere} stored ${storedHere === 1 ? "key is" : "keys are"} kept.` : ""}`}
      >
        {#snippet action()}<Button variant="outline" href={resolve("engines")}>Open Engines</Button>{/snippet}
      </StateBlock>
    {:else}
      <ProviderKeyTable
        provider={row}
        keys={keysOf(row.provider)}
        {canManage}
        {verifying}
        busy={busyProvider === row.provider}
        error={actionErrors[row.provider] ?? null}
        onAdd={() => openCreate(row.provider)}
        onEdit={openEdit}
        onVerify={(key) => void verify(key)}
        onToggle={toggle}
        onDelete={(key) => { deleteError = null; deleteTarget = key; deleteOpen = true; }}
        onMove={move}
        onUse={(key) => useMutation.mutate({ provider: key.provider, key, previous: keysOf(key.provider).find((k) => k.id === row.preferred_key_id) ?? null })}
        onStopPreferring={(key) => useMutation.mutate({ provider: key.provider, key: null, previous: key })}
        onCorrectCredit={(key) => { creditTarget = key; creditOpen = true; }}
      />
    {/if}
  {/if}
</div>

{#if canManage}
  <CreditCorrectionDialog bind:open={creditOpen} target={creditTarget} providerLabel={row?.label ?? "provider"} />
{/if}
{#if canManage}
  <ProviderKeyDialog bind:open={dialogOpen} {providers} {editing} defaultProvider={dialogProvider} />
{/if}

<ConfirmDialog
  bind:open={deleteOpen}
  size="md"
  title={deleteTarget ? `Delete ${deleteTarget.label}?` : "Delete provider key?"}
  description={deleteTarget ? `The ${providerOf(deleteTarget.provider)?.label ?? ""} key ${deleteTarget.key_hint} is removed from this server. It cannot be shown or restored; your provider account keeps it.` : undefined}
  confirmLabel="Delete key"
  busyLabel="Deleting…"
  destructive
  busy={deleteMutation.isPending}
  error={deleteError}
  onConfirm={() => { if (deleteTarget) deleteMutation.mutate(deleteTarget); }}
  onClose={() => { deleteTarget = null; deleteError = null; }}
>
  {#if deleteConsequence}
    <p class={deleteConsequence.lastUsable ? "text-body-sm text-warning" : "text-body-sm text-muted-foreground"}>{deleteConsequence.text}</p>
    {#if deleteTarget && pinsClearedText(deleteTarget, providerOf(deleteTarget.provider)?.base_path ?? null)}
      <p class="text-body-sm text-muted-foreground">{pinsClearedText(deleteTarget, providerOf(deleteTarget.provider)?.base_path ?? null)}</p>
    {/if}
  {/if}
</ConfirmDialog>

<ConfirmDialog
  bind:open={pauseOpen}
  size="md"
  title={pauseTarget ? `Pause ${pauseTarget.label}?` : "Pause provider key?"}
  confirmLabel="Pause key"
  busyLabel="Pausing…"
  busy={stateMutation.isPending}
  error={pauseError}
  onConfirm={() => { if (pauseTarget) stateMutation.mutate(pauseTarget); }}
  onClose={() => { pauseTarget = null; pauseError = null; }}
>
  {#if pauseConsequence}<p class="text-body-sm text-warning">{pauseConsequence.text}</p>{/if}
</ConfirmDialog>
