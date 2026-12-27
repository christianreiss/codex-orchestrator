<script lang="ts">
  /** The stored credentials by name: what each is for, who manages it and how old its value is. The row opens it. */
  import Eye from "@lucide/svelte/icons/eye";
  import Trash2 from "@lucide/svelte/icons/trash-2";
  import { ownerLabel } from "#lib/api/secrets.ts";
  import type { AdminSecret } from "#lib/api/types.ts";
  import SortableHead from "#lib/components/data-table/SortableHead.svelte";
  import { DataTable, IconAction, Timestamp } from "#lib/components/page/index.ts";
  import * as Table from "#lib/components/ui/table/index.ts";

  type Props = {
    secrets: AdminSecret[];
    loading: boolean;
    error: Error | string | null;
    filtered: boolean;
    /** Showing the value and changing the entry are two separate permissions. */
    canReveal: boolean;
    canManage: boolean;
    onRetry: () => void;
    onClear: () => void;
    onOpen: (secret: AdminSecret) => void;
    onReveal: (secret: AdminSecret) => void;
    onRevoke: (secret: AdminSecret) => void;
  };
  let { secrets, loading, error, filtered, canReveal, canManage, onRetry, onClear, onOpen, onReveal, onRevoke }: Props = $props();

  const valueSince = (secret: AdminSecret) => secret.last_rotated_at ?? secret.created_at;
  let sort = $state<{ key: "name" | "changed"; dir: "asc" | "desc" }>({ key: "name", dir: "asc" });
  const sortBy = (key: "name" | "changed") => (sort = { key, dir: sort.key === key && sort.dir === "asc" ? "desc" : "asc" });
  const sorted = $derived(
    secrets.toSorted((a, b) => (sort.dir === "asc" ? 1 : -1) * ((sort.key === "changed" ? valueSince(a).localeCompare(valueSince(b)) : a.name.localeCompare(b.name)) || a.slug.localeCompare(b.slug))),
  );
</script>

<DataTable
  items={sorted}
  {loading}
  {error}
  {onRetry}
  key={(secret) => secret.id}
  {filtered}
  onClearFilters={onClear}
  emptyTitle="No secrets yet"
  emptyDescription="Keep the tokens and passwords here that agents ask you for."
  caption="Secrets"
>
  {#snippet head()}
    <SortableHead label="Name" active={sort.key === "name"} dir={sort.dir} onclick={() => sortBy("name")} class="w-[34%]" />
    <Table.Head class="max-lg:hidden">Purpose</Table.Head>
    <Table.Head class="w-36 max-md:hidden">Managed by</Table.Head>
    <SortableHead label="Changed" active={sort.key === "changed"} dir={sort.dir} onclick={() => sortBy("changed")} class="w-40" />
    <Table.Head class="w-24"><span class="sr-only">Actions</span></Table.Head>
  {/snippet}
  {#snippet row(secret)}
    <Table.Row class="cursor-pointer" onclick={() => onOpen(secret)}>
      <Table.Cell class="max-w-0">
        <span class="flex min-w-0 items-baseline gap-2.5">
          <button type="button" class="max-w-full shrink-0 truncate rounded-sm text-left font-medium outline-hidden focus-visible:ring-2 focus-visible:ring-ring">{secret.name}</button>
          <span class="min-w-0 truncate font-mono text-caption font-normal text-muted-foreground" title={secret.slug}>{secret.slug}</span>
        </span>
      </Table.Cell>
      <Table.Cell class="max-w-0 truncate text-body-sm text-muted-foreground max-lg:hidden" title={secret.description}>{secret.description ?? ""}</Table.Cell>
      <Table.Cell class="text-body-sm text-muted-foreground max-md:hidden">{ownerLabel(secret)}</Table.Cell>
      <Table.Cell class="whitespace-nowrap text-body-sm text-muted-foreground"><Timestamp value={valueSince(secret)} fallback="—" /></Table.Cell>
      <Table.Cell class="py-0 text-right" onclick={(event) => event.stopPropagation()}>
        <span class="row-actions inline-flex">
          {#if canReveal}<IconAction label="Reveal {secret.slug}" size="sm" side="top" onclick={() => onReveal(secret)}>{#snippet tip()}Reveal the value{/snippet}<Eye aria-hidden="true" /></IconAction>{/if}
          {#if canManage}<IconAction label="Revoke {secret.slug}" size="sm" side="top" onclick={() => onRevoke(secret)}>{#snippet tip()}Revoke{/snippet}<Trash2 aria-hidden="true" /></IconAction>{/if}
        </span>
      </Table.Cell>
    </Table.Row>
  {/snippet}
  {#snippet phone(secret)}
    <span class="flex flex-wrap items-baseline gap-x-3">
      <button type="button" class="min-w-0 flex-1 basis-40 rounded-sm text-left font-medium outline-hidden [overflow-wrap:anywhere] min-h-6 after:absolute after:inset-0 focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring" onclick={() => onOpen(secret)}>{secret.name}</button>
      <Timestamp value={valueSince(secret)} fallback="" class="shrink-0 text-body-sm text-muted-foreground" />
    </span>
    {#if secret.description}<p class="mt-0.5 truncate text-body-sm text-muted-foreground">{secret.description}</p>{:else}<p class="mt-0.5 truncate font-mono text-caption font-normal text-muted-foreground">{secret.slug}</p>{/if}
  {/snippet}
</DataTable>
