<script lang="ts">
  /**
   * The Provider keys tab: your own keys at the providers, one group each, spent only where a provider
   * answers instead of a subscription. Built from `GET /admin/provider-keys` alone, so a viewer without
   * `settings.read` sees it too. A provider whose engine is off is left out unless a link names it.
   */
  import { createMutation, useQueryClient } from "@tanstack/svelte-query";
  import { toast } from "svelte-sonner";
  import { resolve } from "$app/paths";
  import { page } from "$app/state";
  import Plus from "@lucide/svelte/icons/plus";
  import { providerForHash } from "#lib/components/api-keys/tabs.ts";
  import HiddenEngineNote from "#lib/components/engines/HiddenEngineNote.svelte";
  import { IconAction, ReadOnly, SettingsGroup, SettingsRow, StateBlock } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import ProviderGroup from "./ProviderGroup.svelte";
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
  import { plural, type Verdict, type VerdictPart } from "#lib/verdict/verdict.ts";

  type Props = {
    /** Set by the page's "Add key" button. */
    adding: boolean;
    /** The page's one line about the keys; null while they load and when there are none. */
    verdict?: Verdict | null;
  };
  let { adding = $bindable(false), verdict = $bindable(null) }: Props = $props();

  const qc = useQueryClient();
  const query = providerKeysQuery();
  const fleet = useFleetEngines();
  const canManage = $derived($authStore.can("keys.manage"));

  const data = $derived(query.data);
  const keysOf = (provider: ProviderId) => failoverOrder((data?.keys ?? []).filter((key) => key.provider === provider));
  const providerOf = (provider: string) => data?.providers.find((entry) => entry.provider === provider) ?? null;

  const linked = $derived(providerForHash(page.url.hash));
  const all = $derived(data?.providers ?? []);
  const offered = $derived(all.filter((entry) => $fleet.isEnabled(entry.engine)));
  const hidden = $derived(all.filter((entry) => !$fleet.isEnabled(entry.engine) && entry.provider !== linked));
  const stocked = $derived(offered.filter((entry) => keysOf(entry.provider).length > 0));
  const without = $derived(offered.filter((entry) => keysOf(entry.provider).length === 0));
  const off = $derived(all.find((entry) => entry.provider === linked && !$fleet.isEnabled(entry.engine)) ?? null);
  const storedOff = $derived(off ? keysOf(off.provider).length : 0);

  $effect(() => {
    const keys = offered.flatMap((entry) => keysOf(entry.provider));
    const waits = offered.filter((entry) => entry.source === "upstream" && !keysOf(entry.provider).some(isUsable));
    const usable = keys.filter(isUsable).length;
    const rejected = keys.filter((key) => key.verification_state === "invalid").length;
    const parts: VerdictPart[] = [
      ...(waits.length ? [{ text: waits.length === 1 ? `${waits[0]!.label} needs a key that works` : `${waits.length} providers need a key that works`, tone: "warning" as const }] : []),
      ...(keys.length ? [{ text: plural(usable, "provider key ready", "provider keys ready"), tone: "muted" as const }] : []),
      ...(rejected ? [{ text: `${rejected} rejected`, tone: "muted" as const }] : []),
    ];
    verdict = parts.length ? { lead: parts[0]!, parts: parts.slice(1) } : null;
  });

  let dialogOpen = $state(false);
  let editingId = $state<number | null>(null);
  const editing = $derived(data?.keys.find((key) => key.id === editingId) ?? null);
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

  function askDelete(key: ProviderKey): void { deleteError = null; deleteTarget = key; deleteOpen = true; }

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

  function openKey(key: ProviderKey | null, provider: ProviderId | null = null): void {
    editingId = key?.id ?? null;
    dialogProvider = provider;
    dialogOpen = true;
  }
  $effect(() => { if (adding) { adding = false; openKey(null); } });

  async function verify(key: ProviderKey): Promise<void> {
    if (verifying.has(key.id)) return;
    verifying = new Set([...verifying, key.id]);
    actionErrors = { ...actionErrors, [key.provider]: null };
    try {
      const record = await providerKeysApi.verify(key.id);
      replace([record]);
      const verdict = VERIFICATION[record.verification_state].label;
      announcement = `${record.label}: ${verdict}${record.verification_reason ? `, ${record.verification_reason}` : ""}`;
      if (record.verification_state === "valid") toast.success(`${record.label} works`);
      else toast.error(`${record.label}: ${verdict}`, { description: record.verification_reason ?? undefined });
    } catch (err) {
      const text = describe(err, providerOf(key.provider));
      actionErrors = { ...actionErrors, [key.provider]: `Could not check ${key.label}. ${text}` };
      toast.error(`Could not check ${key.label}`, { description: text });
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
        ? `${key.label} now goes first${key.credit ? " while its credit lasts" : ""}`
        : `${previous?.label ?? "The key"} no longer goes first; the usual order applies`;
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
      dialogOpen = false;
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

<div class="space-y-8">
  {#if !canManage}<ReadOnly needs="keys.manage" />{/if}
  <p class="sr-only" role="status" aria-live="polite">{announcement}</p>

  {#if query.isPending}
    <StateBlock state="loading" message="Loading provider keys" />
  {:else if query.isError && !data}
    <StateBlock state="error" cause={query.error} message={`Could not load the provider keys: ${errorText(query.error)}`} onRetry={() => void query.refetch()} />
  {:else if data}
    {#if query.isError}<StateBlock state="stale" cause={query.error} message="Could not refresh the provider keys" onRetry={() => void query.refetch()} busy={query.isFetching} />{/if}
    {#if off}
      <section id={`provider-${off.provider}`} class="scroll-mt-20" aria-label={`${off.label} keys`}>
        <StateBlock state="disabled" message={`${engineLabel(off.engine)} is switched off`} description={`So no ${off.label} key can be used.${storedOff ? ` ${storedOff} stored ${storedOff === 1 ? "key is" : "keys are"} kept.` : ""}`}>
          {#snippet action()}<Button variant="outline" href={resolve("engines")}>Open Engines</Button>{/snippet}
        </StateBlock>
      </section>
    {/if}
    {#each stocked as provider (provider.provider)}
      <ProviderGroup
        {provider}
        keys={keysOf(provider.provider)}
        {canManage}
        checking={verifying}
        busy={busyProvider === provider.provider}
        error={actionErrors[provider.provider] ?? null}
        onAdd={() => openKey(null, provider.provider)}
        onOpen={openKey}
        onCheck={(key) => void verify(key)}
        onToggle={toggle}
        onDelete={askDelete}
        onMove={move}
        onPrefer={(key) => useMutation.mutate({ provider: provider.provider, key, previous: keysOf(provider.provider).find((entry) => entry.id === provider.preferred_key_id) ?? null })}
        onCorrectCredit={(key) => { creditTarget = key; creditOpen = true; }}
      />
    {/each}
    {#if without.length}
      <SettingsGroup title={stocked.length ? "No key yet" : "No keys yet"} description={stocked.length ? undefined : "You need one only where a provider answers instead of a subscription."}>
        {#each without as entry (entry.provider)}
          {@const api = entry.base_path ?? "Its API"}
          <SettingsRow id={`provider-${entry.provider}`} engine={entry.engine} label={entry.label} description={entry.source === "upstream" ? undefined : `A subscription answers ${api}.`} note={entry.source === "upstream" ? missing : undefined}>
            {#snippet control()}{#if canManage}<IconAction label={`Add ${entry.label} key`} onclick={() => openKey(null, entry.provider)}><Plus aria-hidden="true" /></IconAction>{/if}{/snippet}
          </SettingsRow>
          {#snippet missing()}<p role="status" class="text-body-sm text-warning">{entry.fallback ? `${api} needs one: until then a subscription answers and uses up its limit.` : `${api} needs one: until then its requests fail (503).`}</p>{/snippet}
        {/each}
      </SettingsGroup>
    {/if}
    <HiddenEngineNote count={hidden.reduce((sum, entry) => sum + keysOf(entry.provider).length, 0)} />
  {/if}
</div>

<ProviderKeyDialog bind:open={dialogOpen} providers={offered} {editing} keys={data?.keys ?? []} defaultProvider={dialogProvider} {canManage} checking={verifying} busy={busyProvider !== null} onCheck={(key) => void verify(key)} onToggle={toggle} onDelete={askDelete} />
{#if canManage}<CreditCorrectionDialog bind:open={creditOpen} target={creditTarget} providerLabel={creditTarget ? (providerOf(creditTarget.provider)?.label ?? "the provider") : "the provider"} />{/if}

<ConfirmDialog
  bind:open={deleteOpen}
  title={`Delete ${deleteTarget?.label ?? "this key"}?`}
  description={deleteTarget ? `The ${providerOf(deleteTarget.provider)?.label ?? ""} key ${deleteTarget.key_hint} is removed from this server and cannot be restored. Your provider account keeps it.` : undefined}
  confirmLabel="Delete key"
  busyLabel="Deleting…"
  destructive
  busy={deleteMutation.isPending}
  error={deleteError}
  onConfirm={() => { if (deleteTarget) deleteMutation.mutate(deleteTarget); }}
  onClose={() => { deleteError = null; }}
>
  {#if deleteTarget && deleteConsequence}
    <p class={["text-body-sm", deleteConsequence.lastUsable ? "text-warning" : "text-muted-foreground"]}>{deleteConsequence.text} {pinsClearedText(deleteTarget, providerOf(deleteTarget.provider)?.base_path ?? null)}</p>
  {/if}
</ConfirmDialog>

<ConfirmDialog
  bind:open={pauseOpen}
  title={`Pause ${pauseTarget?.label ?? "this key"}?`}
  confirmLabel="Pause key"
  busyLabel="Pausing…"
  busy={stateMutation.isPending}
  error={pauseError}
  onConfirm={() => { if (pauseTarget) stateMutation.mutate(pauseTarget); }}
  onClose={() => { pauseError = null; }}
>
  {#if pauseConsequence}<p class="text-body-sm text-warning">{pauseConsequence.text}</p>{/if}
</ConfirmDialog>
