<script lang="ts">
  /**
   * A new app key: its name and the API the app was made for. Who answers and when it expires wait under
   * More options. Then the key itself, shown this one time with the addresses the app needs. Nothing
   * closes while the key is being made, a refusal keeps what was typed, and closing the form asks first.
   */
  import { untrack } from "svelte";
  import { createMutation, useQueryClient } from "@tanstack/svelte-query";
  import ChoiceList from "#lib/components/access/ChoiceList.svelte";
  import CopyValue from "#lib/components/access/CopyValue.svelte";
  import KeyOnceDialog from "#lib/components/access/KeyOnceDialog.svelte";
  import SideSheet from "#lib/components/access/SideSheet.svelte";
  import { DraftGuard, Fact, Facts, MoreOptions } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { CopyButton } from "#lib/components/ui/copy-button/index.ts";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { Label } from "#lib/components/ui/label/index.ts";
  import { Switch } from "#lib/components/ui/switch/index.ts";
  import { keysApi, keyQueryKeys } from "#lib/api/keys.ts";
  import { apiSurfacesQuery, apiStateQuery, engineStateQuery, apiSurfacesQueryKey } from "#lib/api/settings.ts";
  import { providerKeysQuery } from "#lib/api/provider-keys.ts";
  import type { AdminApiKeyCreated, ApiKeyEngine, ApiSurfaceRow, CreateApiKeyPayload } from "#lib/api/types.ts";
  import { askDiscard } from "#lib/utils/discard.svelte.ts";
  import { formatDateTime } from "#lib/utils/format.ts";
  import AnsweredBy from "./AnsweredBy.svelte";
  import BackendPicker from "./BackendPicker.svelte";
  import { BACKEND_LABEL, connectionUrls, curlExample, summaryContext } from "./connection";
  import { GATEWAY_SURFACES, backendSummary, draftRoute, effectiveRoute, keyApiLabel, keyDraft, keySurface, newKeyDraft, newKeyRoute, surfaceStatus, usesProvider, usesSubscription, type BackendDraft, type EffectiveRoute } from "./gateway-model";

  type Props = { open: boolean; defaultEngine?: ApiKeyEngine; onOpenChange: (open: boolean) => void };
  let { open, defaultEngine = "openai", onOpenChange }: Props = $props();

  const qc = useQueryClient();
  const surfaces = apiSurfacesQuery();
  const engines = engineStateQuery();
  const apiState = apiStateQuery();
  const keysQuery = providerKeysQuery();

  let format = $state<ApiKeyEngine>("openai");
  /** What the operator picked; null until then. */
  let chosen = $state.raw<BackendDraft | null>(null);
  let name = $state("");
  let expires = $state(false);
  let expiresAt = $state("");
  let more = $state(false);
  let errors = $state<{ name?: string; expiry?: string }>({});
  // Gate dismissal synchronously, before mutation observers publish pending.
  let creating = $state(false);
  let issued = $state.raw<{ key: AdminApiKeyCreated; format: ApiKeyEngine; baseUrl: string } | null>(null);

  const rowOf = (engine: ApiKeyEngine) => surfaces.data?.surfaces.find((row) => row.surface === keySurface(engine));
  const selected = $derived(rowOf(format));
  const engineRows = $derived(engines.data?.engines ?? []);
  const engineEnabled = (engine: string) => engineRows.find((entry) => entry.engine === engine)?.enabled;
  const context = $derived(summaryContext(engineEnabled, keysQuery.data?.keys));
  /** Until something is picked the key follows its API, or starts on an engine that is on when nobody answers the API. */
  const draft = $derived(chosen ?? newKeyDraft(selected, context, engineRows.filter((entry) => entry.enabled).map((entry) => entry.engine)));
  /** The route this key will get: its own, or the API's. */
  const route = $derived(draftRoute(draft, selected));
  const summary = $derived(backendSummary(route, selected, context));
  /** A picked engine must be on; following the API is only left without an answer when no engine is on. */
  const engineReady = $derived(draft.mode === "follow" || !usesSubscription(route.answer) || (route.backend !== null && engineEnabled(route.backend) === true));
  const statusOf = (row: ApiSurfaceRow, keyRoute: EffectiveRoute) => surfaceStatus(row, { allTrafficOff: apiState.data?.disabled, engineEnabled, engineLabel: (engine) => BACKEND_LABEL[engine] }, keyRoute);

  const setupError = $derived(surfaces.isError || engines.isError || apiState.isError);
  const setupReady = $derived.by(() => {
    // Read every query's data before testing readiness. Query observers track
    // accessed fields; short-circuiting can miss a faster query's data update.
    const engineData = engines.data;
    const stateData = apiState.data;
    return Boolean(selected && engineData && stateData && !setupError);
  });

  /** What is worth knowing before the key exists: that it cannot be used yet, or that it costs. */
  const note = $derived.by(() => {
    if (!selected || !setupReady) return null;
    const status = statusOf(selected, route);
    if (apiState.data?.disabled) return { warn: true, text: "All API traffic is off. The key works once it is back on." };
    if (selected.disabled) return { warn: true, text: `The ${keyApiLabel(format)} API is off. The key works once it is on.` };
    if (status.serving === false) return { warn: true, text: `${status.detail} Until then requests with this key fail.` };
    if (status.tone === "degraded") return { warn: true, text: status.detail };
    if (!chosen && draft.mode !== "follow") return { warn: false, text: `Nobody answers this API now, so ${summary.title} answers this key.` };
    if (usesProvider(route.answer)) return { warn: false, text: route.answer === "credit-drain" ? `Spends the monthly credit of your ${selected.provider_label} keys.` : `Requests with this key are billed to your ${selected.provider_label} account.` };
    return null;
  });
  const expiry = $derived(expires ? (expiresAt ? `expires ${formatDateTime(new Date(expiresAt))}` : "expires") : "never expires");

  const createMut = createMutation<AdminApiKeyCreated, Error, { format: ApiKeyEngine; payload: CreateApiKeyPayload; baseUrl: string }>(() => ({
    mutationFn: ({ format, payload }) => keysApi.create(format, payload),
    onSettled: () => { creating = false; },
    onSuccess: (key, vars) => {
      issued = { key, format: vars.format, baseUrl: vars.baseUrl };
      void qc.invalidateQueries({ queryKey: keyQueryKeys.list(vars.format) });
      void qc.invalidateQueries({ queryKey: apiSurfacesQueryKey });
    },
  }));

  $effect(() => {
    if (!open) return;
    format = defaultEngine;
    chosen = null;
    name = "";
    expires = false;
    expiresAt = "";
    more = false;
    errors = {};
    creating = false;
    issued = null;
    untrack(() => createMut.reset());
  });

  const dirty = $derived(open && !issued && (name.trim() !== "" || format !== defaultEngine || chosen !== null || expires));
  async function close(): Promise<void> {
    if (creating || (dirty && !(await askDiscard("Discard the new key?")))) return;
    onOpenChange(false);
  }

  function submit(): void {
    if (!setupReady || !engineReady || creating || !selected) return;
    const date = expires && expiresAt ? new Date(expiresAt) : null;
    errors = {
      name: name.trim() ? undefined : "Name the key, for example after the app that uses it.",
      expiry: expires && !(date && date.getTime() > Date.now()) ? "Choose a date and time in the future." : undefined,
    };
    if (errors.expiry) more = true;
    if (errors.name || errors.expiry) return;
    creating = true;
    // A key that follows the API sends no route at all.
    createMut.mutate({ format, baseUrl: `${window.location.origin}${selected.base_path}`, payload: { name: name.trim(), ...newKeyRoute(draft), expires_at: date?.toISOString() ?? null } });
  }

  function chooseFormat(value: ApiKeyEngine): void {
    format = value;
    // Another API has another provider and another default, so only a chosen engine carries over.
    if (chosen?.mode !== "subscription") chosen = null;
  }

  const FOR: Record<ApiKeyEngine, string> = { openai: "Most apps", claude: "Apps made for Claude", grok: "Apps made for Grok", kimi: "Apps made for Kimi" };

  const record = $derived(issued?.key.record);
  const issuedRow = $derived(issued ? rowOf(issued.format) : undefined);
  const issuedRoute = $derived(record ? effectiveRoute(record, issuedRow) : null);
  const issuedSummary = $derived(issuedRoute ? backendSummary(issuedRoute, issuedRow, context) : null);
  const urls = $derived(issued ? connectionUrls(issued.format, issued.baseUrl) : []);
  const example = $derived(issued ? curlExample(issued.format, issued.baseUrl, issued.key.key) : "");
  /** Why the new key does not work yet; nothing while it does. */
  const blocked = $derived.by(() => {
    if (!issuedRow || !issuedRoute || !apiState.data) return null;
    const status = statusOf(issuedRow, issuedRoute);
    return status.tone === "ok" || status.tone === "unknown" ? null : status.detail;
  });
</script>

<DraftGuard {dirty} />
<SideSheet open={open && !issued} onOpenChange={(next) => { if (!next) void close(); }} title="New app key" onsubmit={submit}>
  <FormField id="key-name" label="Name" error={errors.name}>
    {#snippet children(f)}<Input id="key-name" bind:value={name} placeholder="CI runner" maxlength={255} autocomplete="off" disabled={creating} aria-invalid={f.invalid} aria-describedby={f.describedBy} />{/snippet}
  </FormField>
  <div class="grid gap-1.5">
    <p class="text-body font-medium" aria-hidden="true">API</p>
    <ChoiceList label="API" columns={2} choices={GATEWAY_SURFACES.map((entry) => ({ value: entry.keys, label: entry.label, description: FOR[entry.keys] }))} value={format} onChange={chooseFormat} disabled={creating} describedBy="key-api-hint" />
    <p id="key-api-hint" class="text-body-sm text-muted-foreground">Choose the one your app speaks. It stays with the key.</p>
  </div>
  <MoreOptions bind:open={more} summary={setupReady ? `${summary.title} answers, ${expiry}` : undefined}>
    <div class="grid gap-1.5">
      <p class="text-body font-medium" aria-hidden="true">Who answers</p>
      <BackendPicker id="key-backend" {draft} surface={selected} allowFollow disabled={!setupReady || creating} onChange={(next) => { chosen = next; }} />
    </div>
    <div class="flex min-h-9 items-center justify-between gap-4">
      <Label for="key-expires-toggle">Expires</Label>
      <Switch id="key-expires-toggle" bind:checked={expires} disabled={creating} />
    </div>
    {#if expires}
      <FormField id="key-expires" label="Expires on" error={errors.expiry}>
        {#snippet children(f)}<Input id="key-expires" type="datetime-local" bind:value={expiresAt} disabled={creating} aria-invalid={f.invalid} aria-describedby={f.describedBy} />{/snippet}
      </FormField>
    {/if}
  </MoreOptions>
  <p role="status" class={["rounded-lg px-4 py-3 text-body-sm empty:hidden", note?.warn ? "bg-warning-muted text-warning-muted-foreground" : "bg-muted"]}>{note?.text ?? ""}</p>
  {#if setupError}
    <div role="alert" class="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-destructive-muted px-4 py-3 text-body-sm text-destructive-muted-foreground">Could not load the APIs.<Button type="button" variant="outline" size="sm" onclick={() => { void surfaces.refetch(); void engines.refetch(); void apiState.refetch(); }}>Retry</Button></div>
  {/if}
  {#if createMut.isError}<p role="alert" class="rounded-lg bg-destructive-muted px-4 py-3 text-body-sm text-destructive-muted-foreground">Could not create the key: {createMut.error.message}</p>{/if}

  {#snippet footer()}
    <Button variant="outline" disabled={creating} onclick={close}>Cancel</Button>
    <Button type="submit" disabled={creating || !setupReady || !engineReady}>{creating ? "Creating…" : "Create key"}</Button>
  {/snippet}
</SideSheet>

<KeyOnceDialog open={open && issued !== null} title="Key created" description={`Copy the key for ${record?.name ?? "the app"} now. It is not shown again.`} value={issued?.key.key ?? ""} testId="issued-key" onClose={() => onOpenChange(false)} onClosed={() => { issued = null; createMut.reset(); }}>
  {#if issued && record}
    <div class="min-w-0">
      {#if urls[0]}<CopyValue {...urls[0]} class="border-y" />{/if}
      <Facts label="Key details">
        {#if issuedSummary}<Fact label="Answered by"><AnsweredBy engine={issuedSummary.engine} title={issuedSummary.title} detail={[issuedSummary.engine ? "" : issuedSummary.detail, keyDraft(record, issuedRow).mode === "follow" ? "" : "Own choice"].filter(Boolean).join(" · ") || undefined} /></Fact>{/if}
        {#if record.expires_at}<Fact label="Expires" value={formatDateTime(record.expires_at)} />{/if}
      </Facts>
    </div>
    {#if blocked}<p role="status" class="rounded-lg bg-warning-muted px-4 py-3 text-body-sm text-warning-muted-foreground">{blocked}</p>{/if}
    <MoreOptions label="More addresses and an example">
      <div class="divide-y">{#each urls.slice(1) as url (url.label)}<CopyValue {...url} />{/each}</div>
      <div class="min-w-0 rounded-lg bg-muted py-3 pl-4 pr-3">
        <div class="mb-2 flex items-center justify-between gap-2">
          <p class="text-body-sm text-muted-foreground">Try it with curl. Take a model ID from the Models URL.</p>
          <CopyButton value={example} variant="ghost" size="icon" subject="curl example" class="shrink-0" toastMessage="curl example copied" />
        </div>
        <pre class="whitespace-pre-wrap break-all font-mono text-caption">{example}</pre>
      </div>
    </MoreOptions>
  {/if}
</KeyOnceDialog>
