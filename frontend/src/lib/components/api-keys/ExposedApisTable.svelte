<script lang="ts">
  /**
   * One row per gateway API: its URL, who answers it (the "Change backend"
   * menu), the default engine of its subscription leg, its switch and its
   * gateway keys. A menu choice applies at once; only a move from the
   * subscription onto a provider key bills a provider account, so that asks first.
   */
  import { resolve } from "$app/paths";
  import { createMutation, useQueryClient } from "@tanstack/svelte-query";
  import { toast } from "svelte-sonner";
  import * as Table from "#lib/components/ui/table/index.ts";
  import { DataTable } from "#lib/components/page/index.ts";
  import * as Select from "#lib/components/ui/select/index.ts";
  import { Switch } from "#lib/components/ui/switch/index.ts";
  import { Badge } from "#lib/components/ui/badge/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { CopyButton } from "#lib/components/ui/copy-button/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import { apiSurfaceMutation, apiSurfacesQuery, apiSurfacesQueryKey } from "#lib/api/settings.ts";
  import { providerKeysApi, providerKeysQuery, providerKeysQueryKey } from "#lib/api/provider-keys.ts";
  import type { ApiBackendEngine, ApiFallback, ApiKeyEngine, ApiSurfaceId, ApiSurfaceRow } from "#lib/api/types.ts";
  import { ApiError, api } from "#lib/api/client.ts";
  import { useFleetEngines, fleetDisabledTitle } from "#lib/engines/fleet-engines.ts";
  import { loadFailure } from "#lib/api/access-denied.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { missingCapabilityReason } from "#lib/auth/capabilities.ts";
  import { keyErrorText } from "#lib/components/provider-keys/provider-key-model.ts";
  import { providerKeysPath } from "./tabs";
  import BackendMenu from "./BackendMenu.svelte";
  import {
    answerOf, choiceLabel, menuProviderKeys, providerEngine, routingErrorText, startsBilling, surfaceChoice, surfaceChoiceSteps, surfaceKeys,
    usesProvider, type Answer, type BackendChoice, type SurfaceStep,
  } from "./gateway-model";

  type Props = { onShowKeys?: (tab: ApiKeyEngine) => void };
  let { onShowKeys }: Props = $props();

  const WIRE_LABEL = { openai: "OpenAI wire", anthropic: "Anthropic wire" } as const;

  const qc = useQueryClient();
  const query = apiSurfacesQuery();
  const mutation = apiSurfaceMutation({ onError: (err) => toast.error(err.message) });

  const origin = $derived(typeof window === "undefined" ? "" : window.location.origin);
  const rows = $derived(query.data?.surfaces ?? []);
  const backends = $derived(query.data?.backends ?? []);
  const backendLabel = (engine: ApiBackendEngine) => backends.find((b) => b.engine === engine)?.label ?? engine;
  // Routing an API to a fleet-disabled backend is refused (409), and an API
  // whose current backend is off answers 503 until it comes back.
  const fleet = useFleetEngines();
  // Choosing who answers spends provider keys, so it is `keys.manage`, not `settings.manage`;
  // the default engine stays `settings.manage`, and reading the provider keys `auth.read_metadata`.
  const canSetSource = $derived($authStore.can("keys.manage"));
  const canSetBackend = $derived($authStore.can("settings.manage"));
  const canReadKeys = $derived($authStore.can("auth.read_metadata"));
  // One provider key list for every row; the menu offers each API's own provider's keys.
  const keysQuery = providerKeysQuery();
  const providerKeys = $derived(keysQuery.data?.keys ?? null);
  // Subscribe now: read first inside the menu's portaled content, the list never arrived there.
  $effect(() => {
    void keysQuery.data;
  });

  // Older servers omit the source fields: that is the subscription with no provider keys.
  const answerFor = (row: ApiSurfaceRow): Answer => answerOf(row.source, row.fallback);
  const providerName = (row: ApiSurfaceRow) => row.provider_label ?? "the provider";
  const usableKeys = (row: ApiSurfaceRow) => row.provider_keys?.usable ?? 0;
  const providerKeysHref = (row: ApiSurfaceRow) => resolve(providerKeysPath(row.provider).slice(1));

  let target = $state<{ row: ApiSurfaceRow; choice: BackendChoice } | null>(null);
  let confirmOpen = $state(false);
  let confirmError = $state<string | null>(null);
  let pendingRow = $state<ApiSurfaceId | null>(null);
  // A refused change stays beside its row (INT-5); the next attempt clears it.
  let rowErrors = $state<Partial<Record<ApiSurfaceId, string>>>({});
  // Only a switch from a non-provider answer needs a usable key (the server's 409 `provider_key_missing`).
  const needsKey = $derived(Boolean(target && answerFor(target.row) === "emulated" && usableKeys(target.row) === 0));

  const rowKeys = (row: ApiSurfaceRow) => (providerKeys ? menuProviderKeys(providerKeys, row.provider) : null);
  const labelOf = (row: ApiSurfaceRow, choice: BackendChoice) =>
    choiceLabel(choice, {
      defaultLabel: defaultLabel(row),
      engineLabel: backendLabel,
      providerLabel: providerName(row),
      keyLabel: (id) => rowKeys(row)?.find((key) => key.id === id)?.label,
    });
  const defaultLabel = (row: ApiSurfaceRow) => `Default (${backendLabel(row.identity_backend)} subscription)`;

  function errorText(err: unknown, row: ApiSurfaceRow): string {
    const error: { message?: string; code?: string } = err instanceof ApiError ? err : { message: err instanceof Error ? err.message : undefined };
    if (error.code === "provider_key_not_usable") return routingErrorText(error);
    return keyErrorText(error, providerName(row), backendLabel(providerEngine(row)));
  }

  /** Run an API's writes in order; returns the refusal text, or null when every write landed. */
  async function apply(row: ApiSurfaceRow, steps: SurfaceStep[], done: string): Promise<string | null> {
    if (steps.length === 0) return null;
    pendingRow = row.surface;
    rowErrors = { ...rowErrors, [row.surface]: undefined };
    try {
      for (const step of steps) {
        if (step.kind === "backend") await api.post<ApiSurfaceRow>(`/admin/api/surfaces/${row.surface}`, { backend: step.backend });
        else await providerKeysApi.setSurfaceSource(row.surface, step.source, step.fallback, step.providerKeyId);
      }
      toast.success(done);
      return null;
    } catch (err) {
      return errorText(err, row);
    } finally {
      pendingRow = null;
      void qc.invalidateQueries({ queryKey: apiSurfacesQueryKey });
      void qc.invalidateQueries({ queryKey: providerKeysQueryKey });
    }
  }

  async function choose(row: ApiSurfaceRow, choice: BackendChoice) {
    // Billing a provider account starts here: ask first (INT-4). Everything else applies at once.
    if (startsBilling(answerFor(row), choice)) {
      confirmError = null;
      target = { row, choice };
      confirmOpen = true;
      return;
    }
    const failed = await apply(row, surfaceChoiceSteps(choice, row), `${row.base_path} is now answered by ${labelOf(row, choice)}`);
    if (failed) rowErrors = { ...rowErrors, [row.surface]: failed };
  }

  async function setFallback(row: ApiSurfaceRow, fallback: ApiFallback) {
    const failed = await apply(
      row,
      [{ kind: "source", source: "upstream", fallback, providerKeyId: row.provider_key_id ?? null }],
      fallback ? `${row.base_path} falls back to the subscription` : `${row.base_path} no longer falls back`,
    );
    if (failed) rowErrors = { ...rowErrors, [row.surface]: failed };
  }

  async function confirmTarget() {
    if (!target) return;
    const { row, choice } = target;
    confirmError = null;
    const failed = await apply(row, surfaceChoiceSteps(choice, row), `${row.base_path} is now answered by ${labelOf(row, choice)}`);
    if (failed) confirmError = failed;
    else { confirmOpen = false; target = null; }
  }

  function menuEngines(row: ApiSurfaceRow) {
    // Engines switched on fleet-wide, plus the current one so it stays visible when off.
    return backends
      .filter((b) => $fleet.isEnabled(b.engine) || b.engine === row.backend)
      .map((b) => ({ engine: b.engine, label: b.label, disabled: !$fleet.isEnabled(b.engine), reason: $fleet.isEnabled(b.engine) ? undefined : fleetDisabledTitle(b.label) }));
  }

  function providerReasonOf(row: ApiSurfaceRow): string | null {
    if (!canReadKeys) return missingCapabilityReason("auth.read_metadata");
    if (keysQuery.isError) return "The provider keys could not be read.";
    if (!$fleet.isEnabled(providerEngine(row))) return `${backendLabel(providerEngine(row))} is switched off fleet-wide, which also stops the ${providerName(row)} key path.`;
    if (usableKeys(row) === 0) return `No usable ${providerName(row)} key is stored yet.`;
    return null;
  }

  function setBackend(row: ApiSurfaceRow, value: string | undefined) {
    const backend = backends.find((b) => b.engine === value)?.engine;
    if (!backend || backend === row.backend) return;
    mutation.mutate(
      { surface: row.surface, backend },
      { onSuccess: () => toast.success(`${row.base_path} now served by ${backendLabel(backend)}`) },
    );
  }

  function setEnabled(row: ApiSurfaceRow, enabled: boolean) {
    mutation.mutate(
      { surface: row.surface, disabled: !enabled },
      { onSuccess: () => toast.success(`${row.base_path} ${enabled ? "enabled" : "disabled"}`) },
    );
  }
</script>

<DataTable
  items={rows}
  loading={query.isPending}
  error={query.isError ? loadFailure(query.error, "Failed to load exposed APIs") : null}
  onRetry={() => void query.refetch()}
  key={(row) => row.surface}
  caption="Exposed APIs"
  reflow
>
  {#snippet head()}
    <Table.Head>API</Table.Head>
    <Table.Head>Base URL</Table.Head>
    <Table.Head>Answered by</Table.Head>
    <Table.Head>Default engine</Table.Head>
    <Table.Head class="text-center">Enabled</Table.Head>
    <Table.Head class="text-right">Keys</Table.Head>
  {/snippet}
  {#snippet row(row)}
    {@const url = `${origin}${row.base_path}`}
    {@const answer = answerFor(row)}
    {@const provider = usesProvider(answer)}
    {@const gate = providerEngine(row)}
    <Table.Row>
      <Table.Cell>
        <p class="text-body font-medium">{row.label}</p>
        <p class="text-caption text-muted-foreground">{WIRE_LABEL[row.wire]}</p>
      </Table.Cell>
      <Table.Cell>
        <div class="flex min-w-0 items-center gap-2">
          <code class="min-w-0 font-mono text-caption text-muted-foreground [overflow-wrap:anywhere]">{url}</code>
          <CopyButton value={url} label="Copy" copiedLabel="Copied" size="sm" toastMessage={`${row.base_path} URL copied`} />
        </div>
      </Table.Cell>
      <Table.Cell>
        <p class="text-caption text-muted-foreground sm:hidden">Answered by</p>
        <div class="flex flex-wrap items-center gap-2">
          <BackendMenu
            id={`api-source-${row.surface}`}
            target={row.base_path}
            current={surfaceChoice(row)}
            fallback={row.fallback ?? null}
            defaultLabel={defaultLabel(row)}
            engines={menuEngines(row)}
            providerLabel={providerName(row)}
            providerKeys={rowKeys(row)}
            providerReason={providerReasonOf(row)}
            engineReason={canSetBackend ? null : missingCapabilityReason("settings.manage")}
            disabledReason={canSetSource ? null : missingCapabilityReason("keys.manage")}
            pending={pendingRow === row.surface}
            onChoose={(choice) => void choose(row, choice)}
            onFallback={(fallback) => void setFallback(row, fallback)}
          />
          {#if provider && usableKeys(row) === 0}
            <a href={providerKeysHref(row)} class="rounded-md">
              <Badge
                variant="warning"
                title={answer === "upstream"
                  ? `${row.base_path} answers 503 until one of its ${providerName(row)} keys is active and not rejected.`
                  : `The subscription answers ${row.base_path} until one of its ${providerName(row)} keys is active and not rejected.`}
              >No usable {providerName(row)} key</Badge>
            </a>
          {:else if provider && !$fleet.isEnabled(gate)}
            <!-- Warning only where the API answers 503 because of it; otherwise the operator's own choice, plain text. -->
            {#if answer === "upstream"}
              <a href={resolve("engines")} class="rounded-md">
                <Badge
                  variant="warning"
                  title={`The ${backendLabel(gate)} master switch also gates the ${providerName(row)} key path, so ${row.base_path} answers 503 until it is turned back on.`}
                >{backendLabel(gate)} off · Turn on under Engines</Badge>
              </a>
            {:else}
              <span
                class="text-caption text-muted-foreground"
                title={`The ${backendLabel(gate)} master switch also gates the ${providerName(row)} key path; the subscription answers ${row.base_path} while its default engine is on.`}
              >{backendLabel(gate)} off</span>
            {/if}
          {/if}
        </div>
        {#if provider}<p class="mt-1 text-caption text-muted-foreground">{providerName(row)}, {usableKeys(row)} usable {usableKeys(row) === 1 ? "key" : "keys"}{#if row.provider_key_id}, pinned key first{/if}</p>{/if}
        {#if rowErrors[row.surface]}<p role="alert" class="mt-1 text-caption text-destructive">{rowErrors[row.surface]}</p>{/if}
      </Table.Cell>
      <Table.Cell>
        <p class="text-caption text-muted-foreground sm:hidden">Default engine</p>
        <div class="flex items-center gap-2">
          <span title={!canSetBackend ? missingCapabilityReason("settings.manage") : answer === "upstream" ? `Not used while ${row.base_path} is answered by a provider API key: it is forwarded to ${providerName(row)}.` : undefined}>
            <Select.Root type="single" value={row.backend} onValueChange={(v) => setBackend(row, v)} disabled={mutation.isPending || answer === "upstream" || !canSetBackend}>
              <Select.Trigger id={`api-backend-${row.surface}`} class="w-32" aria-label={`Backend for ${row.base_path}`}>
                {backendLabel(row.backend)}
              </Select.Trigger>
              <Select.Content>
                <!-- Only engines switched on fleet-wide are offered; the current backend stays
                     listed even when off, so the trigger keeps a matching item. -->
                {#each backends.filter((b) => $fleet.isEnabled(b.engine) || b.engine === row.backend) as b (b.engine)}
                  {@const off = !$fleet.isEnabled(b.engine)}
                  <Select.Item
                    value={b.engine}
                    label={b.label}
                    disabled={off && b.engine !== row.backend}
                    title={off ? fleetDisabledTitle(b.label) : undefined}
                  >
                    {b.label}{#if off}<span class="ml-1.5 text-caption text-muted-foreground">(off)</span>{/if}
                  </Select.Item>
                {/each}
              </Select.Content>
            </Select.Root>
          </span>
          {#if row.backend !== row.identity_backend}
            <Badge variant="info" title={`Native backend: ${backendLabel(row.identity_backend)}`}>rerouted</Badge>
          {/if}
          {#if answer !== "upstream" && !$fleet.isEnabled(row.backend)}
            {#if answer === "emulated"}
              <a href={resolve("engines")} class="rounded-md">
                <Badge
                  variant="warning"
                  title={`${backendLabel(row.backend)} is disabled fleet-wide, so the subscription cannot answer ${row.base_path} until it is turned back on or rerouted.`}
                >backend off · Turn on under Engines</Badge>
              </a>
            {:else}
              <span
                class="text-caption text-muted-foreground"
                title={`${backendLabel(row.backend)} is disabled fleet-wide, so the subscription cannot answer ${row.base_path} while it stays off.`}
              >backend off</span>
            {/if}
          {/if}
        </div>
        {#if answer === "upstream"}
          <p class="mt-1 text-caption text-muted-foreground">Not used with Provider API key</p>
        {:else if answer === "upstream-fallback"}
          <p class="mt-1 text-caption text-muted-foreground">Used when the subscription answers</p>
        {/if}
      </Table.Cell>
      <Table.Cell class="text-center max-sm:text-left">
        <span class="mr-2 align-middle text-caption text-muted-foreground sm:hidden" aria-hidden="true">Enabled</span>
        <span title={canSetBackend ? undefined : missingCapabilityReason("settings.manage")}>
          <Switch checked={!row.disabled} onCheckedChange={(v) => setEnabled(row, v)} disabled={mutation.isPending || !canSetBackend} aria-label={`Enable ${row.base_path}`} />
        </span>
      </Table.Cell>
      <Table.Cell class="text-right max-sm:text-left">
        <span class="text-caption text-muted-foreground sm:hidden">Gateway keys:</span>
        <Button variant="link" size="sm" class="tabular-nums max-sm:px-1" onclick={() => onShowKeys?.(surfaceKeys(row.surface))}>
          {row.key_count} {row.key_count === 1 ? "key" : "keys"} in use
        </Button>
      </Table.Cell>
    </Table.Row>
  {/snippet}
</DataTable>
<details class="mt-2 text-caption text-muted-foreground">
  <summary class="w-fit cursor-pointer py-1">How routing works</summary>
  <div class="mt-1 max-w-prose space-y-2 leading-relaxed">
    <p>
      Each API keeps its URL, wire format, gateway keys and on/off switch. <span class="font-medium text-foreground">Answered by</span> is a menu that changes at once: <span class="font-medium text-foreground">Default</span> (the API's own engine on a subscription), one of the <span class="font-medium text-foreground">Engines</span>, or the provider's <span class="font-medium text-foreground">API keys</span>, either any key in failover order or one key that is always tried first. It decides who answers gateway keys that have no routing of their own; a key with its own routing keeps it when this changes. Only a move from a subscription onto a provider key asks first, because it starts billing the provider account.
    </p>
    <p>
      <span class="font-medium text-foreground">Subscription</span>: a subscription account of the default engine answers through the runner, within the model policy. Gateway keys with an assigned engine keep it when the default changes. Limits follow the engine: Grok refuses streaming and images, Codex reports no token usage, and a model id native to the API that the engine does not serve runs on the engine's default model.
    </p>
    <p>
      <span class="font-medium text-foreground">Provider API key</span>: the request goes unchanged to the API's own provider (OpenAI for /v1, Anthropic for /anthropic/v1, xAI for /grok/v1, Moonshot AI for /kimi/v1) with that provider's keys under its tab here, such as <a class="text-primary underline-offset-2 hover:underline" href={resolve(providerKeysPath("openai").slice(1))}>OpenAI keys</a> (keys with monthly credit left first, soonest reset first; when a key fails, the next one takes over; a chosen key goes first, ahead of credit keys, and the rest follow in that order), and is billed to that provider account. The default engine and the model policy do not apply. The API's own engine switch under Engines still does (Codex for /v1, Claude for /anthropic/v1, and so on); without a usable key the API answers 503.
    </p>
    <p>
      <span class="font-medium text-foreground">If no key can answer → Use the subscription</span>: like Provider API key, but when no provider key could take the request (none usable, all cooling down after a 429, all refused with 401, 403 or 429, none reachable, or the provider's engine switched off) the subscription answers instead, with the default engine and the model policy, and spends subscription quota. It runs the provider's model where the engine's catalog has it, otherwise the engine's default model, and the response names the model that ran. Nothing falls back once the provider has answered (5xx and 529 included), after a timeout or a lost connection, for embeddings, or when the subscription route would refuse the request (streaming /responses, tools on /anthropic/v1). Where the default engine is the provider's own engine (Codex on /v1), switching that engine off stops both.
    </p>
  </div>
</details>

<ConfirmDialog
  bind:open={confirmOpen}
  size="md"
  title={target ? `Answer ${target.row.base_path} with ${labelOf(target.row, target.choice)}?` : "Answer with a provider API key?"}
  description={target
    ? `Requests to ${target.row.base_path} from gateway keys without their own routing go unchanged to ${providerName(target.row)} and are billed to that ${providerName(target.row)} account. Subscriptions stop answering them, and the default engine and model policy no longer apply. "If no key can answer" in the same menu adds the subscription as a fallback.`
    : undefined}
  confirmLabel="Switch to provider API key"
  busyLabel="Switching…"
  busy={target !== null && pendingRow === target.row.surface}
  confirmDisabled={!target || needsKey}
  error={confirmError}
  onConfirm={() => void confirmTarget()}
  onClose={() => { target = null; confirmError = null; }}
>
  {#if target}
    {#if needsKey}
      <p class="text-body-sm text-warning" role="status">
        No usable {providerName(target.row)} key is stored, so {target.row.base_path} cannot be answered by one yet.
        <a class="text-primary underline-offset-2 hover:underline" href={providerKeysHref(target.row)}>Add one under {providerName(target.row)} keys</a> first.
      </p>
    {:else if target.choice.kind === "provider" && target.choice.keyId !== null}
      <p class="text-body-sm text-muted-foreground">
        {labelOf(target.row, target.choice)} is tried first, also ahead of keys with monthly credit left; when it fails, the other usable {providerName(target.row)} keys take over in the order shown under <a class="text-primary underline-offset-2 hover:underline" href={providerKeysHref(target.row)}>{providerName(target.row)} keys</a>. Gateway keys pinned to Subscription keep it.
      </p>
    {:else}
      <p class="text-body-sm text-muted-foreground">
        {usableKeys(target.row)} usable {providerName(target.row)} {usableKeys(target.row) === 1 ? "key" : "keys"}, tried in the order shown under <a class="text-primary underline-offset-2 hover:underline" href={providerKeysHref(target.row)}>{providerName(target.row)} keys</a>. Gateway keys pinned to Subscription keep it.
      </p>
    {/if}
  {/if}
</ConfirmDialog>
