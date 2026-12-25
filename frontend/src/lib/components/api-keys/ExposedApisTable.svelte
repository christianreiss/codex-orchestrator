<script lang="ts">
  /**
   * One row per gateway API: the frontend (its URL), the backend that answers
   * the keys following it (edited in `BackendSheet`), its switch and its keys.
   */
  import { toast } from "svelte-sonner";
  import * as Table from "#lib/components/ui/table/index.ts";
  import { DataTable } from "#lib/components/page/index.ts";
  import { Switch } from "#lib/components/ui/switch/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { CopyButton } from "#lib/components/ui/copy-button/index.ts";
  import { apiSurfaceMutation, apiSurfacesQuery } from "#lib/api/settings.ts";
  import { providerKeysQuery } from "#lib/api/provider-keys.ts";
  import type { ApiKeyEngine, ApiSurfaceId, ApiSurfaceRow } from "#lib/api/types.ts";
  import { useFleetEngines } from "#lib/engines/fleet-engines.ts";
  import { loadFailure } from "#lib/api/access-denied.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { missingCapabilityReason } from "#lib/auth/capabilities.ts";
  import BackendCell from "./BackendCell.svelte";
  import BackendSheet from "./BackendSheet.svelte";
  import { summaryContext } from "./connection";
  import { backendSummary, draftRoute, surfaceDraft, surfaceKeys } from "./gateway-model";

  type Props = { onShowKeys?: (tab: ApiKeyEngine) => void };
  let { onShowKeys }: Props = $props();

  const query = apiSurfacesQuery();
  const mutation = apiSurfaceMutation({ onError: (err) => toast.error(err.message) });

  const origin = $derived(typeof window === "undefined" ? "" : window.location.origin);
  const rows = $derived(query.data?.surfaces ?? []);
  // Who answers spends provider keys, so the source is `keys.manage`; the engine and the switch are
  // `settings.manage`. Either one opens the editor, which names what the viewer cannot change.
  const canSetSource = $derived($authStore.can("keys.manage"));
  const canSetBackend = $derived($authStore.can("settings.manage"));

  const fleet = useFleetEngines();
  const keysQuery = providerKeysQuery();
  const summaryOf = (row: ApiSurfaceRow) => backendSummary(draftRoute(surfaceDraft(row), row), row, summaryContext($fleet.isEnabled, keysQuery.data?.keys));

  let editSurface = $state<ApiSurfaceId | null>(null);
  let editOpen = $state(false);
  const editRow = $derived(rows.find((row) => row.surface === editSurface));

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
    <Table.Head>Frontend</Table.Head>
    <Table.Head>Backend</Table.Head>
    <Table.Head class="text-center">Enabled</Table.Head>
    <Table.Head class="text-right">Keys</Table.Head>
  {/snippet}
  {#snippet row(row)}
    {@const url = `${origin}${row.base_path}`}
    <Table.Row>
      <Table.Cell>
        <p class="text-body font-medium">{row.label}</p>
        <div class="flex min-w-0 items-center gap-2">
          <code class="min-w-0 font-mono text-caption text-muted-foreground [overflow-wrap:anywhere]">{url}</code>
          <CopyButton value={url} label="Copy" copiedLabel="Copied" size="sm" toastMessage={`${row.base_path} URL copied`} />
        </div>
      </Table.Cell>
      <Table.Cell>
        <p class="text-caption text-muted-foreground sm:hidden">Backend</p>
        <BackendCell
          id={`api-backend-${row.surface}`}
          target={row.base_path}
          summary={row.disabled ? { ...summaryOf(row), warning: null } : summaryOf(row)}
          origin={row.source !== "upstream" && row.backend === row.identity_backend ? "Default" : undefined}
          surface={row}
          disabledReason={canSetSource || canSetBackend ? null : missingCapabilityReason("keys.manage")}
          onEdit={() => { editSurface = row.surface; editOpen = true; }}
        />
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
      The <span class="font-medium text-foreground">frontend</span> is the API your application talks to: its URL, wire format, gateway keys and on/off switch. The <span class="font-medium text-foreground">backend</span> is who answers. An API's backend applies to every gateway key that follows it; a key with its own choice keeps that when the API changes.
    </p>
    <p>
      <span class="font-medium text-foreground">Subscription</span>: an account of the chosen engine answers through the runner, within the model policy. Limits follow the engine: Grok and Kimi Code take no images, Codex reports no token usage, and a model id native to the API that the engine does not serve runs on the engine's default model.
    </p>
    <p>
      <span class="font-medium text-foreground">Provider API key</span>: the request goes unchanged to the API's own provider (OpenAI for /v1, Anthropic for /anthropic/v1, xAI for /grok/v1, Moonshot AI for /kimi/v1) and is billed to that account. Keys with monthly credit left go first, soonest reset first; when a key fails, the next one takes over. One key can be chosen to go first, ahead of credit keys. The engine and the model policy do not apply, but the provider's engine switch under Engines does (Codex for /v1, Claude for /anthropic/v1, and so on). Without a usable key the API answers 503.
    </p>
    <p>
      <span class="font-medium text-foreground">Subscription when no key can answer</span>: when no provider key could take the request (none usable, all cooling down after a 429, all refused with 401, 403 or 429, none reachable, or the provider's engine switched off), the fallback engine answers within the model policy and spends subscription quota. It runs the provider's model where its catalog has it, otherwise its default model, and the response names the model that ran. Nothing falls back once the provider has answered (5xx and 529 included), after a timeout or a lost connection, for embeddings, or when the subscription would refuse the request (for example a code interpreter, a file search, or a conversation the provider stores). Where the fallback engine is the provider's own engine (Codex on /v1), switching that engine off stops both.
    </p>
    <p>
      <span class="font-medium text-foreground">Subscription when the monthly credit is used up</span> (OpenAI and Anthropic): only keys with monthly credit left are used, one after another, soonest reset first. Once the credit of all of them is used up, by this server's estimate or because the provider refuses, the fallback engine answers until a credit renews. Keys without a credit are never used, so nothing is billed beyond the credit as far as the estimate is right. A request a subscription cannot answer, such as embeddings or a file upload, then fails with 402 credit_used_up and the renewal date.
    </p>
    <p>
      After either switch the request runs without the settings a subscription does not know (temperature, top_p, top_k); the response names them in <code class="font-mono text-caption">x-gateway-ignored</code>. Streaming, custom tools and JSON formats work on every engine, web search on Claude and, for the OpenAI API, on Codex.
    </p>
  </div>
</details>

<BackendSheet bind:open={editOpen} surface={editRow} />
