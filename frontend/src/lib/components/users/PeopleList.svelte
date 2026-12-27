<script lang="ts">
  /** Everyone with an account: name, role, last sign-in. A row opens the person; who cannot sign in stands apart at the end. */
  import Lock from "@lucide/svelte/icons/lock";
  import Trash2 from "@lucide/svelte/icons/trash-2";
  import UserRoundCheck from "@lucide/svelte/icons/user-round-check";
  import UserRoundX from "@lucide/svelte/icons/user-round-x";
  import Initials from "#lib/components/access/Initials.svelte";
  import SortableHead from "#lib/components/data-table/SortableHead.svelte";
  import { DataTable, IconAction, RowFailure, Timestamp } from "#lib/components/page/index.ts";
  import * as Table from "#lib/components/ui/table/index.ts";
  import { InfoTip } from "#lib/components/ui/tooltip/index.ts";
  import type { AdminUser } from "#lib/api/types.ts";
  import { cn } from "#lib/utils/cn.ts";
  import { OWNER_ONLY, personName, roleLabel, roleRank } from "./roles";

  type Props = {
    people: AdminUser[];
    loading: boolean;
    error: string | Error | null;
    onRetry: () => void;
    filtered: boolean;
    onClearFilters: () => void;
    canManage: boolean;
    /** An owner's row belongs to owners: the server refuses everybody else. */
    locked: (person: AdminUser) => boolean;
    /** The reader's own id. */
    me: number | string | undefined;
    pending: ReadonlySet<number | string>;
    /** The change the server refused, said in the person's row. */
    refused: { id: number | string; text: string; onRetry: () => void } | null;
    onOpen: (person: AdminUser) => void;
    onActive: (person: AdminUser, active: boolean) => void;
    onDelete: (person: AdminUser) => void;
  };
  let { people, loading, error, onRetry, filtered, onClearFilters, canManage, locked, me, pending, refused, onOpen, onActive, onDelete }: Props = $props();

  type SortKey = "person" | "role" | "last_login";
  let sort = $state<{ key: SortKey; dir: "asc" | "desc" }>({ key: "person", dir: "asc" });
  const sortBy = (key: SortKey) => { sort = { key, dir: sort.key === key && sort.dir === "asc" ? "desc" : "asc" }; };

  const seen = (person: AdminUser) => (person.last_login_at ? Date.parse(person.last_login_at) : 0);
  const byName = (a: AdminUser, b: AdminUser) => personName(a).localeCompare(personName(b), undefined, { sensitivity: "base" }) || a.username.localeCompare(b.username);
  const COMPARE: Record<SortKey, (a: AdminUser, b: AdminUser) => number> = {
    person: byName,
    role: (a, b) => roleRank(a.access_level) - roleRank(b.access_level),
    last_login: (a, b) => seen(a) - seen(b),
  };
  const rows = $derived([...people].sort((a, b) => Number(b.active) - Number(a.active) || COMPARE[sort.key](a, b) * (sort.dir === "asc" ? 1 : -1) || byName(a, b)));
  const grouped = $derived(rows.some((person) => !person.active));
  const GROUPS = [{ active: true, label: "Can sign in" }, { active: false, label: "Deactivated" }];

  const opens = (person: AdminUser) => canManage && !locked(person);
  const contact = (person: AdminUser) => [person.name?.trim() ? person.username : null, person.email].filter(Boolean).join(" · ");
</script>

{#snippet identity(person: AdminUser, wide: boolean)}
  <Initials name={personName(person)} quiet={!person.active} />
  <span class="min-w-0">
    <span class="flex min-w-0 items-baseline gap-x-2">
      {#if opens(person)}<button type="button" class={cn("min-h-6 min-w-0 rounded-sm text-left text-body font-medium outline-hidden [overflow-wrap:anywhere] focus-visible:ring-2 focus-visible:ring-ring", !wide && "after:absolute after:inset-0 focus-visible:ring-0 focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring")} onclick={() => onOpen(person)}>{personName(person)}</button>
      {:else}<span class="min-w-0 text-body font-medium [overflow-wrap:anywhere]">{personName(person)}</span>{/if}
      {#if String(person.id) === String(me)}<span class="shrink-0 text-body-sm text-muted-foreground">You</span>{/if}
    </span>
    {#if wide}{#if contact(person)}<span class="block text-body-sm text-muted-foreground [overflow-wrap:anywhere]">{contact(person)}</span>{/if}
    {:else}<span class="block text-body-sm text-muted-foreground">{roleLabel(person.access_level)} · {#if person.last_login_at}<Timestamp value={person.last_login_at} />{:else}Never signed in{/if}</span>{/if}
  </span>
{/snippet}
{#snippet failure(person: AdminUser)}{#if refused?.id === person.id}<RowFailure class="relative z-10 mt-1.5" text={refused.text} onRetry={refused.onRetry} disabled={pending.has(person.id)} />{/if}{/snippet}
{#snippet lastSignIn(person: AdminUser)}{#if person.last_login_at}<Timestamp value={person.last_login_at} />{:else}Never{/if}{/snippet}

<DataTable
  items={rows} {loading} {error} {onRetry} {filtered} {onClearFilters}
  key={(person) => person.id}
  group={grouped ? (person) => ({ id: person.active ? "active" : "deactivated", label: GROUPS[person.active ? 0 : 1]!.label }) : undefined}
  columns={4}
  emptyTitle="No people listed"
  emptyDescription="The server sent an empty list. Reload the page, or sign out and in again."
  caption="People"
>
  {#snippet head()}
    <SortableHead label="Name" active={sort.key === "person"} dir={sort.dir} onclick={() => sortBy("person")} />
    <SortableHead label="Role" active={sort.key === "role"} dir={sort.dir} onclick={() => sortBy("role")} />
    <SortableHead label="Last sign-in" active={sort.key === "last_login"} dir={sort.dir} onclick={() => sortBy("last_login")} />
    <Table.Head class="w-20"><span class="sr-only">Actions</span></Table.Head>
  {/snippet}
  {#snippet row(person)}
    <Table.Row class={opens(person) ? "cursor-pointer" : undefined} onclick={(event: MouseEvent) => { if (opens(person) && !(event.target as HTMLElement).closest("a,button")) onOpen(person); }}>
      <Table.Cell class="whitespace-normal py-2"><span class="flex items-center gap-3">{@render identity(person, true)}</span>{@render failure(person)}</Table.Cell>
      <Table.Cell class={cn("whitespace-nowrap", !person.active && "text-muted-foreground")}>{roleLabel(person.access_level)}</Table.Cell>
      <Table.Cell class="whitespace-nowrap text-body-sm text-muted-foreground">{@render lastSignIn(person)}</Table.Cell>
      <Table.Cell class="py-0">
        {#if canManage && locked(person)}
          <span class="flex justify-end"><InfoTip label={OWNER_ONLY} side="left" class="h-8 w-8 justify-center text-muted-foreground"><Lock class="h-3.5 w-3.5" aria-hidden="true" />{#snippet content()}{OWNER_ONLY}.{/snippet}</InfoTip></span>
        {:else if canManage && String(person.id) !== String(me)}
          <span class="row-actions justify-end">
            <IconAction size="sm" label={`${person.active ? "Deactivate" : "Activate"} ${person.username}`} disabled={pending.has(person.id)} onclick={() => onActive(person, !person.active)}>{#if person.active}<UserRoundX aria-hidden="true" />{:else}<UserRoundCheck aria-hidden="true" />{/if}</IconAction>
            <IconAction size="sm" label={`Delete ${person.username}`} onclick={() => onDelete(person)}><Trash2 aria-hidden="true" /></IconAction>
          </span>
        {/if}
      </Table.Cell>
    </Table.Row>
  {/snippet}
  {#snippet phone(person)}
    <div class="flex min-h-9 items-center gap-3">
      {@render identity(person, false)}
      {#if canManage && locked(person)}<InfoTip label={OWNER_ONLY} side="left" class="ml-auto h-11 w-11 shrink-0 justify-center text-muted-foreground"><Lock class="h-3.5 w-3.5" aria-hidden="true" />{#snippet content()}{OWNER_ONLY}.{/snippet}</InfoTip>{/if}
    </div>
    {@render failure(person)}
  {/snippet}
</DataTable>
