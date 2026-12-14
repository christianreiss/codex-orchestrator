<script lang="ts">
  import { UrlFilters } from "#lib/utils/url-filters.svelte.ts";
  import Timestamp from "#lib/components/page/Timestamp.svelte";
  /**
   * One list of every gateway key, with an API filter in place of four tabs.
   * Keys stay namespaced per API on the server (`/admin/{openai|claude|grok|kimi}/keys`),
   * so this merges the four queries and routes each mutation by the row's API.
   */
  import { createQuery, createMutation, useQueryClient } from "@tanstack/svelte-query";
  import { toast } from "svelte-sonner";
  import Plus from "@lucide/svelte/icons/plus";
  import Trash2 from "@lucide/svelte/icons/trash-2";
  import KeyRound from "@lucide/svelte/icons/key-round";
  import Route from "@lucide/svelte/icons/route";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { Switch } from "#lib/components/ui/switch/index.ts";
  import { Badge } from "#lib/components/ui/badge/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import * as Table from "#lib/components/ui/table/index.ts";
  import { Toolbar, DataTable } from "#lib/components/page/index.ts";
  import SortableHead from "#lib/components/data-table/SortableHead.svelte";
  import RowActions from "#lib/components/data-table/RowActions.svelte";
  import { keysApi, keyQueryKeys, engineLabel, isActive } from "#lib/api/keys.ts";
  import type { AdminApiKey, ApiBackendEngine, ApiFallback, ApiKeyEngine, ApiSurfaceRow, UpdateApiKeyPayload } from "#lib/api/types.ts";
  import { ApiError } from "#lib/api/client.ts";
  import { providerKeysQuery } from "#lib/api/provider-keys.ts";
  import BackendMenu from "./BackendMenu.svelte";
  import { cn } from "#lib/utils/cn.ts";
  import { BACKEND_LABEL } from "./connection";
  import EndpointSummary from "./EndpointSummary.svelte";
  import KeyRoutingDialog from "./KeyRoutingDialog.svelte";
  import {
    GATEWAY_SURFACES, choiceLabel, effectiveRoute, keyApiLabel, keyChoice, keyChoicePatch, keyFallbackPatch, keySurface, menuProviderKeys,
    providerEngine, routeEngine, routingErrorText, startsBilling, surfaceChoice, usesSubscription, type BackendChoice,
  } from "./gateway-model";
  import { authStore } from "#lib/stores/auth.ts";
  import { missingCapabilityReason } from "#lib/auth/capabilities.ts";
  import { loadFailure } from "#lib/api/access-denied.ts";
  import { apiSurfacesQuery, apiSurfacesQueryKey } from "#lib/api/settings.ts";
  import { useFleetEngines } from "#lib/engines/fleet-engines.ts";
  import HiddenEngineNote from "#lib/components/engines/HiddenEngineNote.svelte";

  type Vendor = ApiKeyEngine | "all";
  type KeyRow = AdminApiKey & { format: ApiKeyEngine };
  type Props = { vendor: Vendor; onCreate: () => void };
  let { vendor = $bindable("all"), onCreate }: Props = $props();

  const VENDORS: Array<{ value: Vendor; label: string }> = [
    { value: "all", label: "All" },
    ...GATEWAY_SURFACES.map((entry) => ({ value: entry.keys, label: entry.label })),
  ];

  const qc = useQueryClient();
  const openaiQuery = createQuery<AdminApiKey[]>(() => ({ queryKey: keyQueryKeys.list("openai"), queryFn: () => keysApi.list("openai") }));
  const claudeQuery = createQuery<AdminApiKey[]>(() => ({ queryKey: keyQueryKeys.list("claude"), queryFn: () => keysApi.list("claude") }));
  const grokQuery = createQuery<AdminApiKey[]>(() => ({ queryKey: keyQueryKeys.list("grok"), queryFn: () => keysApi.list("grok") }));
  const kimiQuery = createQuery<AdminApiKey[]>(() => ({ queryKey: keyQueryKeys.list("kimi"), queryFn: () => keysApi.list("kimi") }));

  let revokeOpen = $state(false);
  let revokeTarget = $state<KeyRow | null>(null);
  let routingOpen = $state(false);
  let routingTarget = $state<KeyRow | null>(null);
  // Editing a key's routing is `keys.manage`; without it the action is disabled and says why.
  const canManage = $derived($authStore.can("keys.manage"));
  const filterState = new UrlFilters({ q: "" });
  const search = $derived(filterState.values.q);
  let sortKey = $state<"name" | "last_used">("name");
  let sortDir = $state<"asc" | "desc">("asc");

  const sources = $derived([
    { engine: "openai" as const, q: openaiQuery },
    { engine: "claude" as const, q: claudeQuery },
    { engine: "grok" as const, q: grokQuery },
    { engine: "kimi" as const, q: kimiQuery },
  ]);
  const scoped = $derived(sources.filter((entry) => vendor === "all" || entry.engine === vendor));
  const loading = $derived(scoped.some((entry) => entry.q.isLoading));
  const failure = $derived(scoped.find((entry) => entry.q.isError));
  const error = $derived(failure ? loadFailure(failure.q.error, `Failed to load ${engineLabel(failure.engine)} keys`) : null);
  const everyKey = $derived<KeyRow[]>(scoped.flatMap((entry) => (entry.q.data ?? []).map((record) => ({ ...record, format: entry.engine }))));
  // A key answered by a switched-off engine is kept server-side and listed nowhere but a count: its own
  // backend if it names one, else the one its API serves with.
  const fleet = useFleetEngines();
  const surfaces = apiSurfacesQuery();
  const surfaceOf = (record: KeyRow) => surfaces.data?.surfaces.find((row) => row.surface === keySurface(record.format));
  const routeOf = (record: KeyRow) => effectiveRoute(record, surfaceOf(record));
  // A provider-only key belongs to the provider's engine (OpenAI to Codex, and so on); any key the
  // subscription can answer belongs to its engine.
  const keyEngine = (record: KeyRow) => routeEngine(routeOf(record), surfaceOf(record));
  // The "Change backend" menu: one provider key list for every row (`auth.read_metadata`).
  const canReadKeys = $derived($authStore.can("auth.read_metadata"));
  const keysQuery = providerKeysQuery();
  // Subscribe now: read first inside the menu's portaled content, the list never arrived there.
  $effect(() => {
    void keysQuery.data;
  });
  const rowId = (record: KeyRow) => `${record.format}:${record.id}`;
  let pendingRow = $state<string | null>(null);
  // A refused change stays beside its row (INT-5); the next attempt clears it.
  let rowErrors = $state<Record<string, string | undefined>>({});
  let billing = $state<{ record: KeyRow; choice: BackendChoice } | null>(null);
  let billingOpen = $state(false);
  let billingError = $state<string | null>(null);

  const providerName = (surface: ApiSurfaceRow | undefined) => surface?.provider_label ?? "the provider";
  const menuKeys = (surface: ApiSurfaceRow | undefined) => (keysQuery.data ? menuProviderKeys(keysQuery.data.keys, surface?.provider) : null);
  const labelFor = (surface: ApiSurfaceRow | undefined, choice: BackendChoice, defaultLabel = "API default") =>
    choiceLabel(choice, {
      defaultLabel,
      engineLabel: (engine) => BACKEND_LABEL[engine],
      providerLabel: providerName(surface),
      keyLabel: (id) => menuKeys(surface)?.find((key) => key.id === id)?.label,
    });
  // "API default (Codex subscription)": what a key that follows its API gets right now.
  const keyDefaultLabel = (surface: ApiSurfaceRow | undefined) => {
    if (!surface) return "API default";
    const api = surfaceChoice(surface);
    const words = api.kind === "default" ? `${BACKEND_LABEL[surface.identity_backend]} subscription` : labelFor(surface, api);
    return `API default (${words}${surface.source === "upstream" && surface.fallback === "emulated" ? ", then subscription" : ""})`;
  };
  function menuEngines(record: KeyRow) {
    const pin = record.backend_engine ?? null;
    return [
      ...$fleet.enabled.map((engine) => ({ engine: engine as ApiBackendEngine, label: BACKEND_LABEL[engine as ApiBackendEngine] })),
      ...(pin && !$fleet.isEnabled(pin) ? [{ engine: pin, label: BACKEND_LABEL[pin], disabled: true }] : []),
    ];
  }
  function providerReasonOf(surface: ApiSurfaceRow | undefined): string | null {
    if (!canReadKeys) return missingCapabilityReason("auth.read_metadata");
    if (keysQuery.isError) return "The provider keys could not be read.";
    if (!surface) return "Loading the API.";
    if (!$fleet.isEnabled(providerEngine(surface))) return `${BACKEND_LABEL[providerEngine(surface)]} is switched off fleet-wide, which also stops the ${providerName(surface)} key path.`;
    if ((surface.provider_keys?.usable ?? 0) === 0) return `No usable ${providerName(surface)} key is stored yet.`;
    return null;
  }

  /** Save one key's routing at once; returns the refusal text, or null when it landed. */
  async function patchRouting(record: KeyRow, patch: UpdateApiKeyPayload, done: string): Promise<string | null> {
    pendingRow = rowId(record);
    rowErrors = { ...rowErrors, [rowId(record)]: undefined };
    try {
      const updated = await keysApi.update(record.format, record.id, patch);
      qc.setQueryData<AdminApiKey[]>(keyQueryKeys.list(record.format), (current) => current?.map((k) => (k.id === updated.id ? { ...k, ...updated } : k)));
      toast.success(done);
      return null;
    } catch (err) {
      const error = err instanceof ApiError ? err : { message: err instanceof Error ? err.message : undefined };
      return routingErrorText(error);
    } finally {
      pendingRow = null;
      void qc.invalidateQueries({ queryKey: keyQueryKeys.list(record.format) });
      void qc.invalidateQueries({ queryKey: apiSurfacesQueryKey });
    }
  }

  async function chooseBackend(record: KeyRow, choice: BackendChoice) {
    // Billing a provider account starts here: ask first (INT-4). Everything else applies at once.
    if (startsBilling(routeOf(record).answer, choice)) {
      billingError = null;
      billing = { record, choice };
      billingOpen = true;
      return;
    }
    const surface = surfaceOf(record);
    const failed = await patchRouting(record, keyChoicePatch(choice, record, surface), `${record.name} is now answered by ${labelFor(surface, choice, keyDefaultLabel(surface))}`);
    if (failed) rowErrors = { ...rowErrors, [rowId(record)]: failed };
  }

  async function chooseFallback(record: KeyRow, fallback: ApiFallback) {
    const failed = await patchRouting(
      record,
      keyFallbackPatch(fallback, record, surfaceOf(record)),
      fallback ? `${record.name} falls back to the subscription` : `${record.name} no longer falls back`,
    );
    if (failed) rowErrors = { ...rowErrors, [rowId(record)]: failed };
  }

  async function confirmBilling() {
    if (!billing) return;
    const { record, choice } = billing;
    const surface = surfaceOf(record);
    billingError = null;
    const failed = await patchRouting(record, keyChoicePatch(choice, record, surface), `${record.name} is now answered by ${labelFor(surface, choice)}`);
    if (failed) billingError = failed;
    else { billingOpen = false; billing = null; }
  }

  const all = $derived(everyKey.filter((record) => { const engine = keyEngine(record); return !engine || $fleet.isEnabled(engine); }));
  const hiddenKeys = $derived(everyKey.length - all.length);

  const q = $derived(search.trim().toLowerCase());
  const rows = $derived.by(() => {
    const filtered = q ? all.filter((r) => r.name?.toLowerCase().includes(q) || r.key_prefix?.toLowerCase().includes(q)) : all;
    const dir = sortDir === "asc" ? 1 : -1;
    return [...filtered].sort((a, b) => {
      const cmp = sortKey === "name"
        ? (a.name ?? "").localeCompare(b.name ?? "")
        : (a.last_used_at ?? "").localeCompare(b.last_used_at ?? "");
      return (cmp || (a.name ?? "").localeCompare(b.name ?? "") || a.id - b.id) * dir;
    });
  });

  function onSort(key: "name" | "last_used") {
    if (sortKey === key) sortDir = sortDir === "asc" ? "desc" : "asc";
    else { sortKey = key; sortDir = "asc"; }
  }

  const toggleMutation = createMutation<unknown, Error, { engine: ApiKeyEngine; id: number; active: boolean }, { previousActive?: number | boolean }>(() => ({
    mutationFn: ({ engine, id, active }) => keysApi.toggle(engine, id, active),
    onMutate: async ({ engine, id, active }) => {
      const listKey = keyQueryKeys.list(engine);
      await qc.cancelQueries({ queryKey: listKey });
      const previousActive = qc.getQueryData<AdminApiKey[]>(listKey)?.find((k) => k.id === id)?.is_active;
      qc.setQueryData<AdminApiKey[]>(listKey, (current) => current?.map((k) => (k.id === id ? { ...k, is_active: active ? 1 : 0 } : k)));
      return { previousActive };
    },
    onError: (err, vars, ctx) => {
      // Patch only the row that failed so a concurrent change to another row survives.
      qc.setQueryData<AdminApiKey[]>(keyQueryKeys.list(vars.engine), (current) =>
        current?.map((k) => (k.id === vars.id && ctx?.previousActive !== undefined ? { ...k, is_active: ctx.previousActive } : k)),
      );
      toast.error(`Failed to ${vars.active ? "enable" : "disable"} key`, { description: err.message });
    },
    onSuccess: (_data, vars) => toast.success(vars.active ? "Key enabled" : "Key disabled"),
    onSettled: (_d, _e, vars) => void qc.invalidateQueries({ queryKey: keyQueryKeys.list(vars.engine) }),
  }));

  const deleteMutation = createMutation<unknown, Error, { engine: ApiKeyEngine; id: number }, { previousRecord?: AdminApiKey; previousIndex?: number }>(() => ({
    mutationFn: ({ engine, id }) => keysApi.remove(engine, id),
    onMutate: async ({ engine, id }) => {
      const listKey = keyQueryKeys.list(engine);
      await qc.cancelQueries({ queryKey: listKey });
      const previous = qc.getQueryData<AdminApiKey[]>(listKey);
      const previousIndex = previous?.findIndex((k) => k.id === id);
      const previousRecord = previousIndex !== undefined && previousIndex >= 0 ? previous?.[previousIndex] : undefined;
      qc.setQueryData<AdminApiKey[]>(listKey, (current) => current?.filter((k) => k.id !== id));
      return { previousRecord, previousIndex };
    },
    onError: (err, vars, ctx) => {
      // Re-insert only the row that failed to delete.
      const record = ctx?.previousRecord;
      if (record) {
        qc.setQueryData<AdminApiKey[]>(keyQueryKeys.list(vars.engine), (current) => {
          if (!current || current.some((k) => k.id === record.id)) return current;
          const next = current.slice();
          next.splice(Math.min(ctx?.previousIndex ?? current.length, current.length), 0, record);
          return next;
        });
      }
      toast.error("Failed to revoke key", { description: err.message });
    },
    onSuccess: () => {
      toast.success("Key revoked");
      revokeOpen = false;
      revokeTarget = null;
    },
    onSettled: (_d, _e, vars) => void qc.invalidateQueries({ queryKey: keyQueryKeys.list(vars.engine) }),
  }));

  function formatExpires(s: string | null | undefined): string {
    const d = s ? new Date(s) : null;
    if (!d || Number.isNaN(d.getTime())) return s ?? "Never";
    return d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
  }

  const vendorLabel = (v: Vendor) => (v === "all" ? "All" : keyApiLabel(v));
</script>

<div class="space-y-3">
  <Toolbar
    bind:search={filterState.values.q} filtersActive={filterState.active} onClearFilters={() => filterState.clear()}
    searchPlaceholder="Search keys by name or prefix"
    count={q ? `${rows.length} of ${all.length}` : `${all.length} ${all.length === 1 ? "key" : "keys"}`}
  >
    {#snippet filters()}
      <div role="group" aria-label="Filter keys by API" class="inline-flex max-w-full flex-wrap rounded-md border p-0.5">
        {#each VENDORS as option (option.value)}
          <button
            type="button"
            aria-pressed={vendor === option.value}
            class={cn(
              "h-8 rounded-md px-2.5 text-caption transition-colors focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring",
              vendor === option.value ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground",
            )}
            onclick={() => (vendor = option.value)}
          >{option.label}</button>
        {/each}
      </div>
    {/snippet}
    {#snippet actions()}
      <EndpointSummary onSelect={(next) => (vendor = next)} />
      <Button onclick={onCreate} disabled={!canManage} title={canManage ? undefined : missingCapabilityReason("keys.manage")}><Plus class="h-4 w-4" />New key</Button>
    {/snippet}
  </Toolbar>

  <HiddenEngineNote count={hiddenKeys} />

  <DataTable
    items={rows}
    {loading}
    {error}
    onRetry={() => { void openaiQuery.refetch(); void claudeQuery.refetch(); void grokQuery.refetch(); void kimiQuery.refetch(); }}
    key={(r) => `${r.format}:${r.id}`}
    filtered={q !== ""}
    onClearFilters={() => filterState.clear()}
    emptyIcon={KeyRound}
    emptyTitle={vendor === "all" ? "No API keys yet" : `No ${vendorLabel(vendor)} keys yet`}
    emptyDescription="Issue a key for each application that calls the fleet API."
    caption="API keys"
  >
    {#snippet emptyAction()}<Button variant="outline" onclick={onCreate} disabled={!canManage} title={canManage ? undefined : missingCapabilityReason("keys.manage")}><Plus class="h-4 w-4" />New key</Button>{/snippet}
    {#snippet head()}
      <SortableHead label="Name" active={sortKey === "name"} dir={sortDir} onclick={() => onSort("name")} />
      <Table.Head>API</Table.Head>
      <Table.Head>Answered by</Table.Head>
      <Table.Head>Active</Table.Head>
      <SortableHead label="Last used" active={sortKey === "last_used"} dir={sortDir} onclick={() => onSort("last_used")} class="hidden md:table-cell" />
      <Table.Head class="hidden lg:table-cell">Expires</Table.Head>
      <Table.Head class="w-12"><span class="sr-only">Actions</span></Table.Head>
    {/snippet}
    {#snippet row(record)}
      {@const active = isActive(record)}
      {@const expired = record.expires_at ? new Date(record.expires_at).getTime() < Date.now() : false}
      <Table.Row>
        <Table.Cell>
          <div class="font-medium">{record.name}</div>
          <code class="font-mono text-caption text-muted-foreground">{record.key_prefix}</code>
        </Table.Cell>
        <Table.Cell class="text-body-sm">{vendorLabel(record.format)}</Table.Cell>
        <Table.Cell class="text-body-sm">
          {@const route = routeOf(record)}
          {@const surface = surfaceOf(record)}
          <div class="flex flex-wrap items-center gap-1.5">
            <BackendMenu
              id={`key-backend-${record.format}-${record.id}`}
              target={`key ${record.name}`}
              current={keyChoice(record, surface)}
              fallback={route.fallback}
              defaultLabel={keyDefaultLabel(surface)}
              engines={menuEngines(record)}
              providerLabel={providerName(surface)}
              providerKeys={menuKeys(surface)}
              providerReason={providerReasonOf(surface)}
              disabledReason={canManage ? null : missingCapabilityReason("keys.manage")}
              pending={pendingRow === rowId(record)}
              onChoose={(choice) => void chooseBackend(record, choice)}
              onFallback={(fallback) => void chooseFallback(record, fallback)}
            />
            {#if route.pinned}
              <Badge variant="secondary" title="Pinned: this key keeps its own answer when the API's default changes.">Pinned</Badge>
            {/if}
          </div>
          {@const notes = [
            // A key that follows its API but pins its own engine: the menu's "API default" does not show that engine.
            !route.pinned && route.backendPinned && route.answer === "emulated" && route.backend ? `Engine: ${BACKEND_LABEL[route.backend]} (pinned)` : null,
            usesSubscription(route.answer) && route.backend && route.answer !== "emulated" ? `Fallback engine: ${BACKEND_LABEL[route.backend]}${route.backendPinned ? " (pinned)" : ""}` : null,
          ].filter(Boolean)}
          {#if notes.length > 0}<p class="text-caption text-muted-foreground">{notes.join(" · ")}</p>{/if}
          {#if rowErrors[rowId(record)]}<p role="alert" class="mt-1 text-caption text-destructive">{rowErrors[rowId(record)]}</p>{/if}
        </Table.Cell>
        <Table.Cell>
          <Switch
            checked={active && !expired}
            disabled={toggleMutation.isPending || !canManage || expired}
            title={!canManage ? missingCapabilityReason("keys.manage") : expired ? "Expired keys no longer authenticate." : undefined}
            aria-label={`Active: ${record.name}`}
            onCheckedChange={(next) => toggleMutation.mutate({ engine: record.format, id: Number(record.id), active: next })}
          />
        </Table.Cell>
        <Table.Cell class="hidden text-body-sm md:table-cell">
          {#if record.last_used_at}
            <span title={record.last_used_at}><Timestamp value={record.last_used_at} /></span>
          {:else}
            <span class="text-muted-foreground">Never</span>
          {/if}
          <div class="text-caption text-muted-foreground">{record.use_count.toLocaleString()} {record.use_count === 1 ? "use" : "uses"}</div>
        </Table.Cell>
        <Table.Cell class="hidden text-body-sm lg:table-cell">
          {#if expired}
            <Badge variant="destructive">Expired</Badge>
          {:else if record.expires_at}
            <span title={record.expires_at}>{formatExpires(record.expires_at)}</span>
          {:else}
            <span class="text-muted-foreground">Never</span>
          {/if}
        </Table.Cell>
        <Table.Cell class="text-right">
          <RowActions
            label={`Actions for ${record.name}`}
            actions={[
              {
                label: "Change routing…",
                icon: Route,
                disabled: !canManage,
                reason: canManage ? undefined : missingCapabilityReason("keys.manage"),
                onClick: () => { routingTarget = record; routingOpen = true; },
              },
              { label: "Revoke key", icon: Trash2, destructive: true, disabled: !canManage, reason: canManage ? undefined : missingCapabilityReason("keys.manage"), onClick: () => { revokeTarget = record; revokeOpen = true; } },
            ]}
          />
        </Table.Cell>
      </Table.Row>
    {/snippet}
  </DataTable>
</div>

<ConfirmDialog
  bind:open={revokeOpen}
  title="Revoke API key?"
  description={`${revokeTarget?.name || revokeTarget?.key_prefix || "This key"} will stop working immediately for every client that uses it. This cannot be undone.`}
  confirmLabel="Revoke key"
  destructive
  busy={deleteMutation.isPending}
  onConfirm={() => { if (revokeTarget) deleteMutation.mutate({ engine: revokeTarget.format, id: Number(revokeTarget.id) }); }}
  onClose={() => (revokeTarget = null)}
/>

<ConfirmDialog
  bind:open={billingOpen}
  size="md"
  title={billing ? `Answer ${billing.record.name} with ${labelFor(surfaceOf(billing.record), billing.choice)}?` : "Answer with a provider API key?"}
  description={billing
    ? `This key's requests go unchanged to ${providerName(surfaceOf(billing.record))} and are billed to that account; its subscription stops answering them. "If no key can answer" in the same menu adds the subscription as a fallback.`
    : undefined}
  confirmLabel="Switch to provider API key"
  busyLabel="Switching…"
  busy={billing !== null && pendingRow === rowId(billing.record)}
  confirmDisabled={!billing}
  error={billingError}
  onConfirm={() => void confirmBilling()}
  onClose={() => { billing = null; billingError = null; }}
/>

{#if canManage}
  <KeyRoutingDialog bind:open={routingOpen} record={routingTarget} surface={routingTarget ? surfaceOf(routingTarget) : undefined} />
{/if}
