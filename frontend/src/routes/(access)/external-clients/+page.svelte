<script lang="ts">
  /** Bots and bridges outside the fleet that write with the agents: how far each is trusted, and whether it is there. */
  import { toast } from "svelte-sonner";
  import BookOpen from "@lucide/svelte/icons/book-open";
  import Plus from "@lucide/svelte/icons/plus";
  import { resolve } from "$app/paths";
  import {
    externalClientCreateMutation, externalClientDeleteMutation, externalClientRotateMutation, externalClientUpdateMutation, externalClientsQuery,
    type ExternalClient, type ExternalClientInput,
  } from "#lib/api/externalClients.ts";
  import CopyValue from "#lib/components/access/CopyValue.svelte";
  import KeyOnceDialog from "#lib/components/access/KeyOnceDialog.svelte";
  import ClientList from "#lib/components/external-clients/ClientList.svelte";
  import ClientSheet from "#lib/components/external-clients/ClientSheet.svelte";
  import { IconAction, PageShell, ReadOnly, StatusDot, Timestamp, Toolbar } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import { authStore } from "#lib/stores/auth.ts";
  import { UrlFilters } from "#lib/utils/url-filters.svelte.ts";
  import type { Verdict } from "#lib/verdict/verdict.ts";

  const listQuery = externalClientsQuery();
  const canManage = $derived($authStore.can("external_clients.manage"));
  const clients = $derived(listQuery.data?.clients ?? []);
  const filterState = new UrlFilters({ q: "" });
  const query = $derived(filterState.values.q.trim().toLowerCase());
  const shown = $derived(clients.filter((client) => `${client.name} ${client.description} ${client.trust}`.toLowerCase().includes(query)));

  /** Listening = polled within the server's presence grace (90 s); the clock alone can end it. */
  let now = $state(Date.now());
  $effect(() => {
    const timer = setInterval(() => { now = Date.now(); }, 15_000);
    return () => clearInterval(timer);
  });
  const listening = (client: ExternalClient) => client.enabled && client.last_poll_at !== null && now - Date.parse(client.last_poll_at) < 90_000;

  // How many there are stands at the groups; what they do not say is who is there right now.
  const verdict = $derived.by((): Verdict | null => {
    const on = clients.filter((client) => client.enabled);
    const there = on.filter(listening).length;
    return on.length > 1 ? { lead: { text: there === on.length ? `All ${there} are listening` : there ? `${there} of ${on.length} are listening` : "Nobody is listening right now", tone: "muted" }, parts: [] } : null;
  });

  let sheetOpen = $state(false);
  let sheetError = $state<string | null>(null);
  let editing = $state.raw<ExternalClient | null>(null);
  const edited = $derived(clients.find((client) => client.id === editing?.id) ?? editing);
  function openClient(client: ExternalClient | null): void { editing = client; sheetError = null; sheetOpen = true; }

  /** A key that was just minted. The dialog forgets it once it has left the screen. */
  let issued = $state.raw<{ name: string; key: string; replaced: boolean } | null>(null);
  let issuedOpen = $state(false);
  function showKey(name: string, key: string, replaced: boolean): void { issued = { name, key, replaced }; issuedOpen = true; }

  const createMutation = externalClientCreateMutation({
    onSuccess: ({ client, key }) => { sheetOpen = false; showKey(client.name, key, false); },
    onError: (err) => { sheetError = `Could not create the client: ${err.message}`; },
  });
  const updateMutation = externalClientUpdateMutation({
    onSuccess: () => { sheetOpen = false; toast.success("Client saved"); },
    onError: (err) => { sheetError = `Could not save the client: ${err.message}`; },
  });
  function submit(input: ExternalClientInput): void {
    sheetError = null;
    if (editing) updateMutation.mutate({ id: editing.id, patch: input });
    else createMutation.mutate(input);
  }

  const enabledMutation = externalClientUpdateMutation({
    onSuccess: ({ client }) => toast.success(`${client.name} is ${client.enabled ? "on" : "off"}`),
  });
  const refused = $derived.by(() => {
    const asked = enabledMutation.isError ? enabledMutation.variables : undefined;
    return asked ? { id: asked.id, text: `Could not turn the client ${asked.patch.enabled ? "on" : "off"}: ${enabledMutation.error?.message}`, onRetry: () => enabledMutation.mutate(asked) } : null;
  });

  let target = $state.raw<ExternalClient | null>(null);
  let rotateOpen = $state(false);
  let deleteOpen = $state(false);
  let dialogError = $state<string | null>(null);
  function ask(client: ExternalClient, what: "rotate" | "delete"): void { target = client; dialogError = null; if (what === "rotate") rotateOpen = true; else deleteOpen = true; }
  const rotateMutation = externalClientRotateMutation({
    onSuccess: ({ client, key }) => { rotateOpen = false; showKey(client.name, key, true); },
    onError: (err) => { dialogError = `Could not replace the key: ${err.message}`; },
  });
  const deleteMutation = externalClientDeleteMutation({
    onSuccess: () => { deleteOpen = false; sheetOpen = false; toast.success("Client deleted"); },
    onError: (err) => { dialogError = `Could not delete the client: ${err.message}`; },
  });
</script>

{#snippet presence(client: ExternalClient)}
  {#if listening(client)}<StatusDot state="on" class="mr-1.5 max-sm:hidden" />Listening
  {:else if client.last_poll_at}Last seen <Timestamp value={client.last_poll_at} />
  {:else}Never connected{/if}
{/snippet}

<PageShell title="External clients" description="Bots outside the fleet that write with your agents." {verdict} inlineActions>
  {#snippet actions()}
    <IconAction label="How external clients work (manual)" href={resolve("manual/external-clients")}><BookOpen aria-hidden="true" /></IconAction>
    {#if canManage}<Button onclick={() => openClient(null)}><Plus class="h-4 w-4" aria-hidden="true" />New client</Button>{/if}
  {/snippet}

  {#if !canManage && !listQuery.isError}<ReadOnly needs="external_clients.manage" />{/if}
  {#if clients.length}<Toolbar bind:search={filterState.values.q} searchPlaceholder="Search clients" count={query ? `${shown.length} of ${clients.length}` : undefined} />{/if}
  <ClientList
    clients={shown} loading={listQuery.isPending} error={listQuery.error} onRetry={() => void listQuery.refetch()} filtered={query !== ""} onClearFilters={() => filterState.clear()}
    {canManage} {presence} pending={enabledMutation.isPending ? enabledMutation.variables.id : null} {refused}
    onOpen={openClient} onEnabled={(client, enabled) => enabledMutation.mutate({ id: client.id, patch: { enabled } })} onDelete={(client) => ask(client, "delete")}
  />
</PageShell>

<ClientSheet
  open={sheetOpen} onOpenChange={(next) => (sheetOpen = next)} client={editing ? edited : null} about={presence} submitting={createMutation.isPending || updateMutation.isPending} serverError={sheetError}
  onSubmit={submit} onReplaceKey={(client) => ask(client, "rotate")} onDelete={(client) => ask(client, "delete")}
/>
<KeyOnceDialog
  open={issuedOpen} title={`${issued?.replaced ? "New key" : "Key"} for ${issued?.name ?? "the client"}`} description="It is shown only this once. Never send it in a chat message."
  value={issued?.key ?? ""} testId="external-client-key" doneLabel="I have stored it" onClose={() => (issuedOpen = false)} onClosed={() => (issued = null)}
>
  <CopyValue label="Address" value={`${window.location.origin}/external/v1`} class="border-y" />
</KeyOnceDialog>
<ConfirmDialog
  bind:open={rotateOpen}
  title={`Replace the key of ${target?.name ?? "this client"}?`}
  description="The key it has now stops working at once and its connection ends."
  confirmLabel="Replace key"
  busy={rotateMutation.isPending}
  error={dialogError}
  onConfirm={() => { if (target) rotateMutation.mutate(target.id); }}
/>
<ConfirmDialog
  bind:open={deleteOpen}
  title={`Delete ${target?.name ?? "this client"}?`}
  description="Its key stops working at once. Messages already delivered stay in the history. This cannot be undone."
  confirmLabel="Delete client"
  destructive
  busy={deleteMutation.isPending}
  error={dialogError}
  onConfirm={() => { if (target) deleteMutation.mutate(target.id); }}
/>
