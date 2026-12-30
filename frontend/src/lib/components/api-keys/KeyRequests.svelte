<script lang="ts">
  /**
   * Agents that ask for an app key, above the keys. Nothing shows while nobody asks. Allowing opens the key
   * as asked for, with name, expiry and who answers still to change; the key itself goes to Secrets, never
   * through this page. An agent may also ask to exchange a key that leaked: that ends the old one.
   */
  import { createMutation, useQueryClient } from "@tanstack/svelte-query";
  import { toast } from "svelte-sonner";
  import SideSheet from "#lib/components/access/SideSheet.svelte";
  import { DraftGuard, Fact, Facts, MoreOptions, Panel, StateBlock, Timestamp } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { Label } from "#lib/components/ui/label/index.ts";
  import { Switch } from "#lib/components/ui/switch/index.ts";
  import { keyRequestsApi, keyRequestsQuery, keyRequestsQueryKey, type ApiKeyRequest } from "#lib/api/key-requests.ts";
  import { keyQueryKeys } from "#lib/api/keys.ts";
  import { providerKeysQuery } from "#lib/api/provider-keys.ts";
  import { apiSurfacesQuery, apiSurfacesQueryKey } from "#lib/api/settings.ts";
  import type { CreateApiKeyPayload } from "#lib/api/types.ts";
  import { useFleetEngines } from "#lib/engines/fleet-engines.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { askDiscard } from "#lib/utils/discard.svelte.ts";
  import { formatDateTime } from "#lib/utils/format.ts";
  import BackendPicker from "./BackendPicker.svelte";
  import { summaryContext } from "./connection";
  import { FOLLOW_API, backendSummary, draftRoute, newKeyRoute, sameDraft, surfaceKeys, surfaceLabel, usesProvider, type BackendDraft } from "./gateway-model";

  const qc = useQueryClient();
  const requests = keyRequestsQuery();
  const surfaces = apiSurfacesQuery();
  const providerKeys = providerKeysQuery();
  const fleet = useFleetEngines();
  const canManage = $derived($authStore.can("keys.manage"));
  const rows = $derived(requests.data?.requests ?? []);

  let target = $state.raw<ApiKeyRequest | null>(null);
  let mode = $state<"allow" | "deny">("allow");
  let open = $state(false);
  let name = $state("");
  let expires = $state(false);
  let expiresAt = $state("");
  let draft = $state.raw<BackendDraft>(FOLLOW_API);
  let more = $state(false);
  let reason = $state("");
  let errors = $state<{ name?: string; expiry?: string }>({});
  /** Kept while the sheet closes, so its words do not change on the way out. */
  const exchange = $derived(target?.replaces ?? null);

  const surface = $derived(surfaces.data?.surfaces.find((row) => row.surface === target?.api));
  const route = $derived(draftRoute(draft, surface));
  const summary = $derived(backendSummary(route, surface, summaryContext($fleet.isEnabled, providerKeys.data?.keys)));
  /** `datetime-local` wants local time without a zone. */
  const localInput = (iso: string) => { const date = new Date(iso); return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16); };
  const asker = (row: ApiKeyRequest) => row.agent_name ?? "An agent";
  const host = (row: ApiKeyRequest) => row.fqdn ?? `host #${row.host_id}`;

  function ask(row: ApiKeyRequest, next: "allow" | "deny"): void {
    target = row;
    mode = next;
    name = row.name;
    expires = row.expires_at !== null;
    expiresAt = row.expires_at ? localInput(row.expires_at) : "";
    draft = FOLLOW_API;
    more = false;
    reason = "";
    errors = {};
    answer.reset();
    open = true;
  }

  const answer = createMutation<unknown, Error, { row: ApiKeyRequest; allow: Parameters<typeof keyRequestsApi.approve>[1] | null; reason: string | null }>(() => ({
    mutationFn: ({ row, allow, reason }) => (allow ? keyRequestsApi.approve(row.id, allow) : keyRequestsApi.deny(row.id, reason)),
    onSuccess: (_data, { row, allow }) => {
      toast.success(allow ? `Key ${row.replaces ? "replaced" : "created"} and stored as ${row.secret_slug}` : `Request from ${asker(row)} declined`);
      open = false;
    },
    onSettled: (_data, _error, { row }) => {
      void qc.invalidateQueries({ queryKey: keyRequestsQueryKey });
      void qc.invalidateQueries({ queryKey: keyQueryKeys.list(surfaceKeys(row.api)) });
      void qc.invalidateQueries({ queryKey: apiSurfacesQueryKey });
    },
  }));

  const dirty = $derived(open && target !== null && !answer.isPending && (mode === "deny" ? reason.trim() !== "" : name !== target.name || expires !== (target.expires_at !== null) || expiresAt !== (target.expires_at ? localInput(target.expires_at) : "") || !sameDraft(draft, FOLLOW_API)));
  async function setOpen(next: boolean): Promise<void> {
    if (!next && (answer.isPending || (dirty && !(await askDiscard("Discard your answer?"))))) return;
    open = next;
  }

  function submit(): void {
    if (!target || answer.isPending) return;
    if (mode === "deny") return answer.mutate({ row: target, allow: null, reason: reason.trim() || null });
    const date = expires && expiresAt ? new Date(expiresAt) : null;
    errors = {
      name: exchange || name.trim() ? undefined : "Name the key, for example after the app that uses it.",
      expiry: expires && !(date && date.getTime() > Date.now()) ? "Choose a date and time in the future." : undefined,
    };
    if (errors.name || errors.expiry) return;
    const expires_at = date?.toISOString() ?? null;
    answer.mutate({ row: target, reason: null, allow: exchange ? { expires_at } : { name: name.trim(), ...newKeyRoute(draft), expires_at } });
  }
</script>

<DraftGuard {dirty} />
{#if requests.isError && rows.length === 0}
  <StateBlock state="error" cause={requests.error} message="Could not load the key requests, so an agent may be waiting" onRetry={() => void requests.refetch()} />
{:else if rows.length}
  <section aria-labelledby="key-requests-title" class="space-y-2">
    <h2 id="key-requests-title" class="text-body font-semibold">Asked for by agents</h2>
    <Panel as="ul" label="Key requests">
      {#each rows as row (row.id)}
        <li class="flex flex-col gap-3 px-4 py-3.5 sm:flex-row sm:items-start">
          <div class="min-w-0 flex-1 space-y-0.5">
            <p class="text-body font-medium [overflow-wrap:anywhere]">{row.replaces ? `Replace ${row.name}` : row.name}</p>
            <p class="line-clamp-3 text-body-sm [overflow-wrap:anywhere]">{row.purpose}</p>
            <p class="text-body-sm text-muted-foreground [overflow-wrap:anywhere]">{asker(row)} on {host(row)} · {surfaceLabel(row.api)} API · <Timestamp value={row.created_at} /></p>
          </div>
          {#if canManage}
            <div class="flex shrink-0 gap-2" role="group" aria-label="Answer the key request {row.name}">
              <Button size="sm" class="max-sm:grow" onclick={() => ask(row, "allow")}>{row.replaces ? "Replace…" : "Allow…"}</Button>
              <Button size="sm" variant="outline" class="max-sm:grow" onclick={() => ask(row, "deny")}>Decline…</Button>
            </div>
          {/if}
        </li>
      {/each}
    </Panel>
  </section>
{/if}

<SideSheet {open} onOpenChange={(next) => void setOpen(next)} title={mode === "deny" ? "Decline this request?" : exchange ? "Replace this key?" : "Allow this key?"} onsubmit={submit}>
  {#if target}
    {#if mode === "allow" && !exchange}
      <FormField id="key-request-name" label="Name" error={errors.name}>
        {#snippet children(f)}<Input id="key-request-name" bind:value={name} maxlength={255} autocomplete="off" disabled={answer.isPending} aria-invalid={f.invalid} aria-describedby={f.describedBy} />{/snippet}
      </FormField>
    {/if}
    <Facts label="What the agent asks for">
      <Fact label="Asked by" value={`${asker(target)} on ${host(target)}`} />
      {#if exchange}
        <Fact label="Old key" value={exchange.key_prefix ? `${target.name} (${exchange.key_prefix})` : `${target.name}, already revoked`} />
        {#if exchange.key_prefix}<Fact label="Last used">{#if exchange.last_used_at}<Timestamp value={exchange.last_used_at} />{:else}Never used{/if}</Fact>{/if}
      {/if}
      <Fact label={exchange ? "Reason" : "Purpose"} value={target.purpose} />
      <Fact label="API" value={surfaceLabel(target.api)} />
      <Fact label="Stored as secret" value={target.secret_slug} />
      {#if mode === "deny" && target.expires_at}<Fact label="Expires" value={formatDateTime(target.expires_at)} />{/if}
    </Facts>
    {#if mode === "allow"}
      <div class="flex min-h-9 items-center justify-between gap-4">
        <Label for="key-request-expires-toggle">Expires</Label>
        <Switch id="key-request-expires-toggle" bind:checked={expires} disabled={answer.isPending} />
      </div>
      {#if expires}
        <FormField id="key-request-expires" label="Expires on" error={errors.expiry}>
          {#snippet children(f)}<Input id="key-request-expires" type="datetime-local" bind:value={expiresAt} disabled={answer.isPending} aria-invalid={f.invalid} aria-describedby={f.describedBy} />{/snippet}
        </FormField>
      {/if}
      {#if exchange}
        <p class="text-body-sm text-muted-foreground">{exchange.key_prefix ? "The old key stops at once. Apps that still use it need a restart." : "The agent gets a new key of this name."}</p>
      {:else}
        <MoreOptions bind:open={more} summary={surface ? `${summary.title} answers` : undefined}>
          <div class="grid gap-1.5">
            <p class="text-body font-medium" aria-hidden="true">Who answers</p>
            <BackendPicker id="key-request-backend" {draft} {surface} allowFollow disabled={!surface || answer.isPending} onChange={(next) => { draft = next; }} />
          </div>
        </MoreOptions>
        <p role="status" class="rounded-lg bg-muted px-4 py-3 text-body-sm empty:hidden">{surface && usesProvider(route.answer) ? `Requests with this key spend money or credit at ${surface.provider_label}.` : ""}</p>
        <p class="text-body-sm text-muted-foreground">Every host that may read this secret can use the key. Revoking the key removes the secret too.</p>
      {/if}
    {:else}
      <FormField id="key-request-reason" label="Reason (optional)" hint="The agent reads it.">
        {#snippet children(f)}<Input id="key-request-reason" bind:value={reason} maxlength={1000} autocomplete="off" disabled={answer.isPending} aria-describedby={f.describedBy} />{/snippet}
      </FormField>
    {/if}
    {#if answer.isError}<p role="alert" class="rounded-lg bg-destructive-muted px-4 py-3 text-body-sm text-destructive-muted-foreground">{mode === "deny" ? "Could not decline the request" : exchange ? "Could not replace the key" : "Could not create the key"}: {answer.error.message}</p>{/if}
  {/if}
  {#snippet footer()}
    <Button variant="outline" disabled={answer.isPending} onclick={() => void setOpen(false)}>Cancel</Button>
    {#if mode === "allow"}<Button type="submit" disabled={answer.isPending}>{exchange ? (answer.isPending ? "Replacing…" : "Replace key") : answer.isPending ? "Creating…" : "Create key"}</Button>
    {:else}<Button type="submit" variant="destructive" disabled={answer.isPending}>{answer.isPending ? "Declining…" : "Decline"}</Button>{/if}
  {/snippet}
</SideSheet>
