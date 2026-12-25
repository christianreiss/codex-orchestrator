<script lang="ts">
  import { formatDateTime } from "#lib/utils/format.ts";
  import { createMutation, useQueryClient } from "@tanstack/svelte-query";
  import { untrack } from "svelte";
  import { toast } from "svelte-sonner";
  import KeyRound from "@lucide/svelte/icons/key-round";
  import * as Dialog from "#lib/components/ui/dialog/index.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { Label } from "#lib/components/ui/label/index.ts";
  import { Switch } from "#lib/components/ui/switch/index.ts";
  import { CopyButton } from "#lib/components/ui/copy-button/index.ts";
  import { keysApi, keyQueryKeys } from "#lib/api/keys.ts";
  import { apiSurfacesQuery, apiStateQuery, engineStateQuery, apiSurfacesQueryKey } from "#lib/api/settings.ts";
  import { providerKeysQuery } from "#lib/api/provider-keys.ts";
  import type { AdminApiKeyCreated, ApiKeyEngine, ApiSurfaceRow, CreateApiKeyPayload } from "#lib/api/types.ts";
  import BackendPicker from "./BackendPicker.svelte";
  import BackendSummary from "./BackendSummary.svelte";
  import { FORMAT_LABEL, BACKEND_LABEL, connectionUrls, curlExample, summaryContext } from "./connection";
  import { GATEWAY_SURFACES, backendSummary, draftRoute, effectiveRoute, keyDraft, keySurface, newKeyDraft, newKeyRoute, surfaceStatus, usesSubscription, type BackendDraft, type EffectiveRoute } from "./gateway-model";

  type Props = {
    open: boolean;
    defaultEngine?: ApiKeyEngine;
    onOpenChange?: (open: boolean) => void;
  };
  let { open = $bindable(false), defaultEngine = "openai", onOpenChange }: Props = $props();
  const qc = useQueryClient();
  const surfaces = apiSurfacesQuery();
  const engines = engineStateQuery();
  const apiState = apiStateQuery();
  let format = $state<ApiKeyEngine>("openai");
  /** What the operator picked; null until then. */
  let chosen = $state.raw<BackendDraft | null>(null);
  let name = $state("");
  let expiresEnabled = $state(false);
  let expiresAt = $state("");
  // Gate dismissal synchronously, before mutation observers publish pending.
  let creating = $state(false);
  let issued = $state<AdminApiKeyCreated | null>(null);
  let issuedConnection = $state<{ format: ApiKeyEngine; baseUrl: string } | null>(null);
  const selected = $derived(surfaces.data?.surfaces.find(row => row.surface === keySurface(format)));
  const origin = $derived(typeof window === "undefined" ? "" : window.location.origin);
  const baseUrl = $derived(selected ? `${origin}${selected.base_path}` : "");
  const engineRows = $derived(engines.data?.engines ?? []);
  const keysQuery = providerKeysQuery();
  const engineEnabled = (engine: string) => engineRows.find((entry) => entry.engine === engine)?.enabled;
  const context = $derived(summaryContext(engineEnabled, keysQuery.data?.keys));
  /** Until something is picked the key follows its API, or starts on an engine that is on when nobody answers the API. */
  const draft = $derived(chosen ?? newKeyDraft(selected, context, engineRows.filter((entry) => entry.enabled).map((entry) => entry.engine)));
  /** The route this key will get: its own, or the API's. */
  const route = $derived(draftRoute(draft, selected));
  /** A picked engine must be on; following the API is only left without an answer when no engine is on. */
  const engineReady = $derived(draft.mode === "follow" || !usesSubscription(route.answer) || (route.backend !== null && engineEnabled(route.backend) === true));
  /** Serving state of a key's route on its API (one rule with the Endpoints summary and Routing). */
  function keyStatus(row: ApiSurfaceRow, keyRoute: EffectiveRoute) {
    return surfaceStatus(row, { allTrafficOff: apiState.data?.disabled, engineEnabled, engineLabel: (engine) => BACKEND_LABEL[engine] }, keyRoute);
  }
  const setupError = $derived(surfaces.isError || engines.isError || apiState.isError);
  const setupReady = $derived.by(() => {
    // Read every query's data before testing readiness. Query observers track
    // accessed fields; short-circuiting can miss a faster query's data update.
    const engineData = engines.data;
    const stateData = apiState.data;
    return Boolean(selected && engineData && stateData && !setupError);
  });
  const draftStatus = $derived(selected && setupReady ? keyStatus(selected, route) : null);
  const canSubmit = $derived(Boolean(name.trim()) && setupReady && !creating && engineReady);
  const connection = $derived(issuedConnection);
  const urls = $derived(connection ? connectionUrls(connection.format, connection.baseUrl) : []);
  const example = $derived(connection && issued ? curlExample(connection.format, connection.baseUrl, issued.key) : "");
  const connectionSurface = $derived(surfaces.data?.surfaces.find(row => row.surface === (connection ? keySurface(connection.format) : "")));
  const connectionRoute = $derived(issued ? effectiveRoute(issued.record, connectionSurface) : null);
  const connectionOrigin = $derived(issued && keyDraft(issued.record, connectionSurface).mode !== "follow" ? "Own choice" : "Follows API");
  const availability = $derived.by(() => {
    if (setupError) return "Status unavailable";
    if (!apiState.data || !connectionSurface || !engines.data || !connectionRoute) return "Checking availability…";
    const status = keyStatus(connectionSurface, connectionRoute);
    if (status.tone === "ok") return "Enabled";
    return status.tone === "degraded" ? `Enabled. ${status.detail}` : status.detail;
  });

  const createMut = createMutation<AdminApiKeyCreated, Error, {
    format: ApiKeyEngine; payload: CreateApiKeyPayload; baseUrl: string;
  }>(() => ({
    mutationFn: ({ format, payload }) => keysApi.create(format, payload),
    onSettled: () => { creating = false; },
    onSuccess: (data, vars) => {
      issuedConnection = { format: vars.format, baseUrl: vars.baseUrl };
      issued = data;
      void qc.invalidateQueries({ queryKey: keyQueryKeys.list(vars.format) });
      void qc.invalidateQueries({ queryKey: apiSurfacesQueryKey });
    },
  }));

  $effect(() => {
    if (open) {
      format = defaultEngine;
      chosen = null;
      name = "";
      expiresEnabled = false;
      expiresAt = "";
      issued = null;
      creating = false;
      issuedConnection = null;
      untrack(() => createMut.reset());
    }
  });

  function handleSubmit(event: SubmitEvent) {
    event.preventDefault();
    if (!canSubmit) return;
    const trimmed = name.trim();
    if (!trimmed) return;
    const date = expiresEnabled && expiresAt ? new Date(expiresAt) : null;
    if (expiresEnabled && (!date || Number.isNaN(date.getTime()) || date.getTime() <= Date.now())) {
      toast.error("Choose a future expiration date and time");
      return;
    }
    creating = true;
    // A key that follows the API sends no route at all.
    createMut.mutate({ format, baseUrl, payload: { name: trimmed, ...newKeyRoute(draft), expires_at: date?.toISOString() ?? null } });
  }

  function chooseFormat(value: string) {
    format = value as ApiKeyEngine;
    // Another API has another provider and another default, so only a chosen engine carries over.
    if (chosen?.mode !== "subscription") chosen = null;
  }

  function handleDialogOpenChange(next: boolean) {
    if (!next && creating) { open = true; return; }
    open = next;
    if (!next) { issued = null; issuedConnection = null; createMut.reset(); }
    onOpenChange?.(next);
  }
</script>

<Dialog.Root bind:open={() => open, handleDialogOpenChange}>
  <Dialog.Content size="wide" class="flex max-h-[calc(100dvh-2rem)] flex-col gap-0 overflow-hidden p-0 sm:p-0">
    <Dialog.Header class="shrink-0 border-b p-5 pr-14 text-left sm:p-6 sm:pr-14">
      <Dialog.Title class="flex items-center gap-2">
        <KeyRound class="h-5 w-5 {issued ? 'text-success' : 'text-muted-foreground'}" />
        {issued ? "Key created" : "New API key"}
      </Dialog.Title>
      <Dialog.Description>
        {#if issued}Connection details for <span class="font-medium break-all">{issued.record.name}</span>. Copy the full key now; it is shown only once.
        {:else}The frontend is the API your application talks to. The backend is who answers its requests.{/if}
      </Dialog.Description>
    </Dialog.Header>

    <div class="min-h-0 overflow-y-auto p-5 sm:p-6">
      {#if issued && connection}
        <div class="grid min-w-0 gap-6 md:grid-cols-2">
          <section class="min-w-0 space-y-4" aria-label="Key details">
            <div class="rounded-md border bg-muted/40 p-4">
              <div class="mb-3 flex flex-wrap items-center justify-between gap-2">
                <h3 class="text-body font-semibold">API key</h3>
                <CopyButton value={issued.key} label="Copy key" copiedLabel="Copied" size="sm" />
              </div>
              <code class="block break-all font-mono text-body" data-testid="issued-key">{issued.key}</code>
              <p class="mt-3 text-caption text-muted-foreground">Save this key before closing. If you lose it, create a replacement.</p>
            </div>
            <dl class="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-3 text-body">
              <dt class="text-muted-foreground">API</dt><dd>{FORMAT_LABEL[connection.format]}</dd>
              <dt class="text-muted-foreground">Answered by</dt><dd>{#if connectionRoute}<BackendSummary summary={backendSummary(connectionRoute, connectionSurface, context)} origin={connectionOrigin} />{/if}</dd>
              <dt class="text-muted-foreground">Expires</dt><dd>{issued.record.expires_at ? formatDateTime(issued.record.expires_at) : "Never"}</dd>
              <dt class="text-muted-foreground">Availability</dt><dd><span role="status">{availability}</span></dd>
            </dl>
            <p class="text-caption text-muted-foreground">{connectionOrigin === "Own choice" ? "This key keeps its own choice when the API's changes." : "This key follows the API, also when somebody else answers it later."} Change it later in the key list, under Answered by.</p>
          </section>
          <section class="min-w-0 space-y-3" aria-label="Connection URLs">
            <h3 class="text-body font-semibold">Connect your application</h3>
            {#each urls as url (url.label)}
              <div class="min-w-0">
                <div class="mb-1 flex items-center justify-between gap-2">
                  <span class="text-caption font-medium">{url.label}{url.label === "Base URL" ? " · SDK setting" : ""}</span>
                  <CopyButton value={url.value} label="Copy" subject={url.label} copiedLabel="Copied" variant="ghost" size="sm" class="shrink-0" />
                </div>
                <code class="block break-all rounded-md border bg-muted/40 px-3 py-2 font-mono text-caption">{url.value}</code>
              </div>
            {/each}
          </section>
        </div>
        <details class="mt-5 min-w-0 rounded-md border p-4">
          <summary class="cursor-pointer text-body font-medium">Try a request with curl</summary>
          <p class="mt-3 text-caption text-muted-foreground">Replace MODEL_ID_FROM_MODELS_URL with an ID returned by the Models URL. The base URL above is for SDK configuration; this example uses a complete request URL.</p>
          <div class="my-2 flex justify-end"><CopyButton value={example} label="Copy curl example" size="sm" /></div>
          <pre class="whitespace-pre-wrap break-all font-mono text-caption">{example}</pre>
        </details>
      {:else}
        <form id="new-api-key" onsubmit={handleSubmit}>
          <fieldset disabled={creating} class="grid min-w-0 gap-6 md:grid-cols-2">
            <div class="min-w-0 space-y-5">
              <div class="grid gap-2">
                <Label for="key-name">Name</Label>
                <Input id="key-name" bind:value={name} placeholder="e.g. CI runner, laptop" required autocomplete="off" />
              </div>
              <div class="grid gap-2">
                <Label for="key-format">API</Label>
                <SimpleSelect
                  id="key-format"
                  class="w-full"
                  value={format}
                  options={GATEWAY_SURFACES.map((entry) => ({ value: entry.keys, label: FORMAT_LABEL[entry.keys] }))}
                  disabled={creating}
                  aria-describedby="key-format-hint"
                  onValueChange={chooseFormat}
                />
                <p id="key-format-hint" class="text-caption text-muted-foreground">Matches your application’s SDK and request format. Fixed once the key exists.</p>
              </div>
              <div class="grid gap-2">
                <h3 class="text-body-sm font-medium">Who answers</h3>
                <BackendPicker id="key-backend" {draft} surface={selected} allowFollow disabled={!setupReady || creating} onChange={(next) => { chosen = next; }} />
              </div>
            </div>
            <div class="min-w-0 space-y-5">
              <div class="rounded-md border bg-muted/40 p-4">
                <h3 class="text-body font-semibold">Connection preview</h3>
                <p class="mt-1 text-caption text-muted-foreground">Base URL for your SDK</p>
                {#if baseUrl}<code class="mt-3 block break-all font-mono text-caption">{baseUrl}</code>{/if}
                <div class="mt-3"><BackendSummary summary={backendSummary(route, selected, context)} origin={draft.mode === "follow" ? "Follows API" : "Own choice"} /></div>
                <p class="mt-2 text-caption text-muted-foreground">{!setupReady ? "Loading connection settings…" : draftStatus?.tone === "ok" ? "API traffic is enabled." : draftStatus?.tone === "degraded" ? `API traffic is enabled. ${draftStatus.detail}` : apiState.data?.disabled ? "All API traffic is disabled. You can create a key now and enable traffic in the Routing tab." : selected?.disabled ? "This API is disabled. You can create a key now and enable it in the Routing tab." : `${draftStatus?.detail ?? ""} Until then this key's requests fail.`}</p>
              </div>
              <div class="flex items-center justify-between gap-3 rounded-md border p-3">
                <div><Label for="key-expires-toggle">Expires</Label><p class="text-caption text-muted-foreground">Off = never expires.</p></div>
                <Switch id="key-expires-toggle" aria-label="Set an expiration date" checked={expiresEnabled} onCheckedChange={(v) => (expiresEnabled = v)} disabled={creating} />
              </div>
              {#if expiresEnabled}
                <div class="grid gap-2"><Label for="key-expires">Expiration date &amp; time</Label><Input id="key-expires" type="datetime-local" bind:value={expiresAt} required /></div>
              {/if}
              <p class="text-caption text-muted-foreground">The full key and copyable connection URLs appear after creation.</p>
            </div>
          </fieldset>
          {#if setupError}
            <div role="alert" class="mt-4 text-body text-destructive">Could not load connection settings. <Button type="button" variant="link" onclick={() => { void surfaces.refetch(); void engines.refetch(); void apiState.refetch(); }}>Retry</Button></div>
          {/if}
          {#if createMut.isError}<p role="alert" class="mt-4 text-body text-destructive">Failed to create key: {createMut.error.message}</p>{/if}
        </form>
      {/if}
    </div>

    <Dialog.Footer class="shrink-0 border-t p-5 sm:p-6">
      {#if issued}<Button onclick={() => handleDialogOpenChange(false)}>Done</Button>
      {:else}
        <Button type="button" variant="outline" onclick={() => handleDialogOpenChange(false)} disabled={creating}>Cancel</Button>
        <Button type="submit" form="new-api-key" disabled={!canSubmit}>{creating ? "Creating…" : "Create key"}</Button>
      {/if}
    </Dialog.Footer>
  </Dialog.Content>
</Dialog.Root>
