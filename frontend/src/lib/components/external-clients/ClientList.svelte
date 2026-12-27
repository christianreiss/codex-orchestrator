<script lang="ts">
  /** Every external client: what it is, how far agents trust it, whether it is there. A row opens it; what is switched off stands apart at the end. */
  import Power from "@lucide/svelte/icons/power";
  import Trash2 from "@lucide/svelte/icons/trash-2";
  import type { Snippet } from "svelte";
  import { DataTable, IconAction, RowFailure } from "#lib/components/page/index.ts";
  import * as Table from "#lib/components/ui/table/index.ts";
  import { EXTERNAL_TRUST, type ExternalClient } from "#lib/api/externalClients.ts";
  import { cn } from "#lib/utils/cn.ts";

  type Props = {
    clients: ExternalClient[];
    loading: boolean;
    error: Error | null;
    onRetry: () => void;
    filtered: boolean;
    onClearFilters: () => void;
    canManage: boolean;
    /** Whether it is there right now, in words. */
    presence: Snippet<[ExternalClient]>;
    /** The client whose switch is being saved. */
    pending: string | null;
    /** The switch the server refused, said in the client's row. */
    refused: { id: string; text: string; onRetry: () => void } | null;
    onOpen: (client: ExternalClient) => void;
    onEnabled: (client: ExternalClient, enabled: boolean) => void;
    onDelete: (client: ExternalClient) => void;
  };
  let { clients, loading, error, onRetry, filtered, onClearFilters, canManage, presence, pending, refused, onOpen, onEnabled, onDelete }: Props = $props();

  const rows = $derived([...clients].sort((a, b) => Number(b.enabled) - Number(a.enabled) || a.name.localeCompare(b.name, undefined, { sensitivity: "base" })));
  const GROUPS = [{ enabled: true, label: "Can connect" }, { enabled: false, label: "Off" }];
  const grouped = $derived(rows.some((client) => !client.enabled));
  const trust = (client: ExternalClient) => EXTERNAL_TRUST.find((level) => level.value === client.trust)?.label ?? client.trust;
  const about = (client: ExternalClient) => [client.description, client.project_repository_key && "sees one repository"].filter(Boolean).join(" · ");
</script>

{#snippet name(client: ExternalClient, cover: boolean)}
  {#if canManage}<button type="button" class={cn("min-h-6 min-w-0 rounded-sm text-left text-body font-medium outline-hidden [overflow-wrap:anywhere] focus-visible:ring-2 focus-visible:ring-ring", cover && "after:absolute after:inset-0 focus-visible:ring-0 focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring")} onclick={() => onOpen(client)}>{client.name}</button>
  {:else}<span class="text-body font-medium [overflow-wrap:anywhere]">{client.name}</span>{/if}
{/snippet}

{#snippet failure(client: ExternalClient)}{#if refused?.id === client.id}<RowFailure class="relative z-10 mt-1.5" text={refused.text} onRetry={refused.onRetry} disabled={pending === client.id} />{/if}{/snippet}

<DataTable
  items={rows} {loading} {error} {onRetry} {filtered} {onClearFilters}
  key={(client) => client.id}
  group={grouped ? (client) => ({ id: String(client.enabled), label: GROUPS[client.enabled ? 0 : 1]!.label }) : undefined}
  columns={canManage ? 5 : 4}
  emptyTitle="No external clients yet"
  emptyDescription="A bot or bridge gets its own key here and can then write with your agents."
  caption="External clients"
>
  {#snippet head()}
    <Table.Head>Name</Table.Head>
    <Table.Head>Trust</Table.Head>
    <Table.Head>Key</Table.Head>
    <Table.Head>Connection</Table.Head>
    {#if canManage}<Table.Head class="w-20"><span class="sr-only">Actions</span></Table.Head>{/if}
  {/snippet}
  {#snippet row(client)}
    <Table.Row class={canManage ? "cursor-pointer" : undefined} onclick={(event: MouseEvent) => { if (canManage && !(event.target as HTMLElement).closest("a,button")) onOpen(client); }}>
      <Table.Cell class="max-w-sm whitespace-normal py-2">{@render name(client, false)}{#if about(client)}<span class="block text-body-sm text-muted-foreground [overflow-wrap:anywhere]">{about(client)}</span>{/if}{@render failure(client)}</Table.Cell>
      <Table.Cell class={cn("whitespace-nowrap", !client.enabled && "text-muted-foreground")}>{trust(client)}</Table.Cell>
      <Table.Cell class="whitespace-nowrap"><code class="font-mono text-caption text-muted-foreground">{client.key_prefix}…</code></Table.Cell>
      <Table.Cell class="whitespace-nowrap text-body-sm text-muted-foreground">{@render presence(client)}</Table.Cell>
      {#if canManage}
        <Table.Cell class="py-0">
          <span class="row-actions justify-end">
            <IconAction size="sm" label={`Turn ${client.enabled ? "off" : "on"} ${client.name}`} disabled={pending === client.id} onclick={() => onEnabled(client, !client.enabled)}><Power aria-hidden="true" /></IconAction>
            <IconAction size="sm" label={`Delete ${client.name}`} onclick={() => onDelete(client)}><Trash2 aria-hidden="true" /></IconAction>
          </span>
        </Table.Cell>
      {/if}
    </Table.Row>
  {/snippet}
  {#snippet phone(client)}
    {@render name(client, true)}
    <p class="text-body-sm text-muted-foreground">{trust(client)} · {@render presence(client)}</p>
    {@render failure(client)}
  {/snippet}
</DataTable>
