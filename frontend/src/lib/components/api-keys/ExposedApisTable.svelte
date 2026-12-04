<script lang="ts">
  /**
   * One row per gateway API: its URL, who answers it ("Answered by"), the
   * default engine of its subscription leg, its switch and its gateway keys.
   * Both provider answers bill a provider account, so choosing one asks first.
   */
  import { base } from "$app/paths";
  import { createMutation, useQueryClient } from "@tanstack/svelte-query";
  import { toast } from "svelte-sonner";
  import * as Table from "$lib/components/ui/table";
  import { DataTable } from "$lib/components/page";
  import * as Select from "$lib/components/ui/select";
  import { SimpleSelect } from "$lib/components/ui/select";
  import { Switch } from "$lib/components/ui/switch";
  import { Badge } from "$lib/components/ui/badge";
  import { Button } from "$lib/components/ui/button";
  import { CopyButton } from "$lib/components/ui/copy-button";
  import ConfirmDialog from "$lib/components/ui/confirm-dialog.svelte";
  import { apiSurfaceMutation, apiSurfacesQuery, apiSurfacesQueryKey } from "$lib/api/settings";
  import { providerKeysApi, providerKeysQueryKey } from "$lib/api/provider-keys";
  import type { ApiBackendEngine, ApiKeyEngine, ApiSurfaceRow } from "$lib/api/types";
  import { ApiError } from "$lib/api/client";
  import { useFleetEngines, fleetDisabledTitle } from "$lib/engines/fleet-engines";
  import { loadFailure } from "$lib/api/access-denied";
  import { authStore } from "$lib/stores/auth";
  import { missingCapabilityReason } from "$lib/auth/capabilities";
  import { keyErrorText } from "$lib/components/provider-keys/provider-key-model";
  import { providerKeysPath } from "./tabs";
  import { ANSWER_LABEL, ANSWER_OPTIONS, answerOf, isAnswer, providerEngine, routeOf, surfaceKeys, usesProvider, type Answer } from "./gateway-model";

  type Props = { onShowKeys?: (tab: ApiKeyEngine) => void };
  let { onShowKeys }: Props = $props();

  const WIRE_LABEL = { openai: "OpenAI wire", anthropic: "Anthropic wire" } as const;

  const qc = useQueryClient();
  const query = apiSurfacesQuery();
  const mutation = apiSurfaceMutation({ onError: (err) => toast.error(err.message) });

  const origin = $derived(typeof window === "undefined" ? "" : window.location.origin);
  const rows = $derived($query.data?.surfaces ?? []);
  const backends = $derived($query.data?.backends ?? []);
  const backendLabel = (engine: ApiBackendEngine) => backends.find((b) => b.engine === engine)?.label ?? engine;
  // Routing an API to a fleet-disabled backend is refused (409), and an API
  // whose current backend is off answers 503 until it comes back.
  const fleet = useFleetEngines();
  // Choosing who answers spends provider keys, so it is `keys.manage`, not `settings.manage`.
  const canSetSource = $derived($authStore.can("keys.manage"));

  // Older servers omit the source fields: that is the subscription with no provider keys.
  const answerFor = (row: ApiSurfaceRow): Answer => answerOf(row.source, row.fallback);
  const providerName = (row: ApiSurfaceRow) => row.provider_label ?? "the provider";
  const usableKeys = (row: ApiSurfaceRow) => row.provider_keys?.usable ?? 0;
  const providerKeysHref = (row: ApiSurfaceRow) => `${base}${providerKeysPath(row.provider)}`;

  let target = $state<{ row: ApiSurfaceRow; answer: Answer } | null>(null);
  let confirmOpen = $state(false);
  let confirmError = $state<string | null>(null);
  // Only a switch from a non-provider answer needs a usable key (the server's 409 `provider_key_missing`).
  const needsKey = $derived(Boolean(target && answerFor(target.row) === "emulated" && usableKeys(target.row) === 0));

  const sourceMutation = createMutation<ApiSurfaceRow, Error, { row: ApiSurfaceRow; answer: Answer }>({
    mutationFn: ({ row, answer }) => {
      const { source, fallback } = routeOf(answer);
      return providerKeysApi.setSurfaceSource(row.surface, source, fallback);
    },
    onSuccess: (_data, { row, answer }) => {
      toast.success(`${row.base_path} is now answered by ${ANSWER_LABEL[answer]}`);
      confirmOpen = false;
      target = null;
    },
    onError: (err, { row, answer }) => {
      const text = keyErrorText(err instanceof ApiError ? err : { message: err.message }, providerName(row), backendLabel(providerEngine(row)));
      if (usesProvider(answer)) confirmError = text;
      else toast.error(`Could not switch ${row.base_path} to Subscription`, { description: text });
    },
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: apiSurfacesQueryKey });
      void qc.invalidateQueries({ queryKey: providerKeysQueryKey });
    },
  });

  function setAnswer(row: ApiSurfaceRow, value: string) {
    if (!isAnswer(value) || value === answerFor(row)) return;
    if (value === "emulated") {
      // Going back to the subscription costs nothing and needs no confirmation.
      $sourceMutation.mutate({ row, answer: "emulated" });
      return;
    }
    // Both provider answers bill the provider account; the fallback also spends subscription quota.
    confirmError = null;
    target = { row, answer: value };
    confirmOpen = true;
  }

  function setBackend(row: ApiSurfaceRow, value: string | undefined) {
    const backend = backends.find((b) => b.engine === value)?.engine;
    if (!backend || backend === row.backend) return;
    $mutation.mutate(
      { surface: row.surface, backend },
      { onSuccess: () => toast.success(`${row.base_path} now served by ${backendLabel(backend)}`) },
    );
  }

  function setEnabled(row: ApiSurfaceRow, enabled: boolean) {
    $mutation.mutate(
      { surface: row.surface, disabled: !enabled },
      { onSuccess: () => toast.success(`${row.base_path} ${enabled ? "enabled" : "disabled"}`) },
    );
  }
</script>

<DataTable
  items={rows}
  loading={$query.isPending}
  error={$query.isError ? loadFailure($query.error, "Failed to load exposed APIs") : null}
  onRetry={() => void $query.refetch()}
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
          <span title={canSetSource ? undefined : missingCapabilityReason("keys.manage")}>
            <SimpleSelect
              id={`api-source-${row.surface}`}
              class="w-[18.5rem] max-w-full"
              aria-label={`${row.base_path} answered by`}
              value={answer}
              options={ANSWER_OPTIONS}
              disabled={!canSetSource || $sourceMutation.isPending}
              onValueChange={(value) => setAnswer(row, value)}
            />
          </span>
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
            <Badge
              variant="warning"
              title={answer === "upstream"
                ? `The ${backendLabel(gate)} master switch also gates the ${providerName(row)} key path, so ${row.base_path} answers 503 until it is turned back on.`
                : `The ${backendLabel(gate)} master switch also gates the ${providerName(row)} key path; the subscription answers ${row.base_path} while its default engine is on.`}
            >{backendLabel(gate)} off</Badge>
          {/if}
        </div>
        {#if provider}<p class="mt-1 text-caption text-muted-foreground">{providerName(row)}, {usableKeys(row)} usable {usableKeys(row) === 1 ? "key" : "keys"}</p>{/if}
      </Table.Cell>
      <Table.Cell>
        <p class="text-caption text-muted-foreground sm:hidden">Default engine</p>
        <div class="flex items-center gap-2">
          <span title={answer === "upstream" ? `Not used while ${row.base_path} is answered by a provider API key: it is forwarded to ${providerName(row)}.` : undefined}>
            <Select.Root type="single" value={row.backend} onValueChange={(v) => setBackend(row, v)} disabled={$mutation.isPending || answer === "upstream"}>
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
            <Badge
              variant="warning"
              title={`${backendLabel(row.backend)} is disabled fleet-wide, so the subscription cannot answer ${row.base_path} until it is turned back on or rerouted.`}
            >backend off</Badge>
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
        <Switch checked={!row.disabled} onCheckedChange={(v) => setEnabled(row, v)} disabled={$mutation.isPending} aria-label={`Enable ${row.base_path}`} />
      </Table.Cell>
      <Table.Cell class="text-right max-sm:text-left">
        <span class="text-caption text-muted-foreground sm:hidden">Gateway keys:</span>
        <Button variant="link" size="sm" class="tabular-nums max-sm:px-1" onclick={() => onShowKeys?.(surfaceKeys(row.surface))}>
          {row.key_count} active
        </Button>
      </Table.Cell>
    </Table.Row>
  {/snippet}
</DataTable>
<details class="mt-2 text-caption text-muted-foreground">
  <summary class="w-fit cursor-pointer py-1">How routing works</summary>
  <div class="mt-1 max-w-prose space-y-2 leading-relaxed">
    <p>
      Each API keeps its URL, wire format, gateway keys and on/off switch. <span class="font-medium text-foreground">Answered by</span> decides who answers gateway keys that have no routing of their own; a key with its own routing keeps it when this changes.
    </p>
    <p>
      <span class="font-medium text-foreground">Subscription</span>: a subscription account of the default engine answers through the runner, within the model policy. Gateway keys with an assigned engine keep it when the default changes. Limits follow the engine: Grok refuses streaming and images, Codex reports no token usage, and a model id native to the API that the engine does not serve runs on the engine's default model.
    </p>
    <p>
      <span class="font-medium text-foreground">Provider API key</span>: the request goes unchanged to the API's own provider (OpenAI for /v1, Anthropic for /anthropic/v1, xAI for /grok/v1, Moonshot AI for /kimi/v1) with that provider's keys under its tab here, such as <a class="text-primary underline-offset-2 hover:underline" href={`${base}${providerKeysPath("openai")}`}>OpenAI keys</a> (keys with monthly credit left first, soonest reset first; when a key fails, the next one takes over), and is billed to that provider account. The default engine and the model policy do not apply. The API's own engine switch under Engines still does (Codex for /v1, Claude for /anthropic/v1, and so on); without a usable key the API answers 503.
    </p>
    <p>
      <span class="font-medium text-foreground">Provider API key, then subscription</span>: like Provider API key, but when no provider key could take the request (none usable, all cooling down after a 429, all refused with 401, 403 or 429, none reachable, or the provider's engine switched off) the subscription answers instead, with the default engine and the model policy, and spends subscription quota. It runs the provider's model where the engine's catalog has it, otherwise the engine's default model, and the response names the model that ran. Nothing falls back once the provider has answered (5xx and 529 included), after a timeout or a lost connection, for embeddings, or when the subscription route would refuse the request (streaming /responses, tools on /anthropic/v1). Where the default engine is the provider's own engine (Codex on /v1), switching that engine off stops both.
    </p>
  </div>
</details>

<ConfirmDialog
  bind:open={confirmOpen}
  size="md"
  title={target
    ? target.answer === "upstream-fallback"
      ? `Answer ${target.row.base_path} with ${providerName(target.row)} API keys, then the subscription?`
      : `Answer ${target.row.base_path} with ${providerName(target.row)} API keys?`
    : "Answer with a provider API key?"}
  description={target
    ? `Requests to ${target.row.base_path} from gateway keys without their own routing go unchanged to ${providerName(target.row)} with the stored provider keys and are billed to that ${providerName(target.row)} account. ${
        target.answer === "upstream-fallback"
          ? `When no ${providerName(target.row)} key can take a request, the ${backendLabel(target.row.backend)} subscription answers instead and spends subscription quota; once ${providerName(target.row)} has answered, even with an error, nothing falls back.`
          : "Subscriptions stop answering them, and the default engine and model policy no longer apply."
      }`
    : undefined}
  confirmLabel={target?.answer === "upstream-fallback" ? "Switch to Provider API key, then subscription" : "Switch to Provider API key"}
  busyLabel="Switching…"
  busy={$sourceMutation.isPending}
  confirmDisabled={!target || needsKey}
  error={confirmError}
  onConfirm={() => { if (target) { confirmError = null; $sourceMutation.mutate({ row: target.row, answer: target.answer }); } }}
  onClose={() => { target = null; confirmError = null; }}
>
  {#if target}
    {#if needsKey}
      <p class="text-body-sm text-warning" role="status">
        No usable {providerName(target.row)} key is stored, so {target.row.base_path} cannot be answered by one yet.
        <a class="text-primary underline-offset-2 hover:underline" href={providerKeysHref(target.row)}>Add one under {providerName(target.row)} keys</a> first.
      </p>
    {:else}
      <p class="text-body-sm text-muted-foreground">
        {usableKeys(target.row)} usable {providerName(target.row)} {usableKeys(target.row) === 1 ? "key" : "keys"}, tried in the order shown under <a class="text-primary underline-offset-2 hover:underline" href={providerKeysHref(target.row)}>{providerName(target.row)} keys</a>. Gateway keys pinned to Subscription keep it.
      </p>
    {/if}
  {/if}
</ConfirmDialog>
