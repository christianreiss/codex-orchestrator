<script lang="ts">
  /** Who can sign in to this console. The list is the page; adding, editing and the roles open beside it. */
  import { page } from "$app/state";
  import { goto } from "$app/navigation";
  import { toast } from "svelte-sonner";
  import Ellipsis from "@lucide/svelte/icons/ellipsis";
  import Plus from "@lucide/svelte/icons/plus";
  import Trash2 from "@lucide/svelte/icons/trash-2";
  import UserRoundKey from "@lucide/svelte/icons/user-round-key";
  import { Notice, PageShell, ReadOnly, Toolbar } from "#lib/components/page/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import * as DropdownMenu from "#lib/components/ui/dropdown-menu/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import PeopleList from "#lib/components/users/PeopleList.svelte";
  import PersonSheet from "#lib/components/users/PersonSheet.svelte";
  import RolesSheet from "#lib/components/users/RolesSheet.svelte";
  import { isOwner, OWNER_ONLY, personName, roleLabel } from "#lib/components/users/roles.ts";
  import { loadFailure } from "#lib/api/access-denied.ts";
  import { createUserCreateMutation, createUserDeleteMutation, createUsersQuery, createUserUpdateMutation, createWipeUsersMutation } from "#lib/api/users.ts";
  import type { AdminUser, AdminUserPayload } from "#lib/api/types.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { UrlFilters } from "#lib/utils/url-filters.svelte.ts";
  import { plural, type Verdict } from "#lib/verdict/verdict.ts";

  const usersQuery = createUsersQuery();
  const createMut = createUserCreateMutation();
  const updateMut = createUserUpdateMutation();
  const deleteMut = createUserDeleteMutation();
  const wipeMut = createWipeUsersMutation();
  const users = $derived(usersQuery.data ?? []);
  const errorText = (err: unknown, fallback: string) => (err instanceof Error && err.message) || fallback;

  // The server refuses what this page leaves out: changes without `users.manage`, and owners changed by anybody else.
  const canManage = $derived($authStore.can("users.manage"));
  const actorIsOwner = $derived(isOwner($authStore.user?.access_level));
  const hasOwner = $derived(users.some((user) => user.active && isOwner(user.access_level)));
  /** Owner is offered to an owner, and to an admin only while a loaded list has no active owner. */
  const canGrantOwner = $derived(actorIsOwner || (usersQuery.isSuccess && !hasOwner));
  const locked = (user: AdminUser) => !actorIsOwner && isOwner(user.access_level);

  const verdict = $derived.by((): Verdict | null => {
    if (!users.length) return null;
    const active = users.filter((user) => user.active).length;
    return { lead: { text: `${plural(active, "person", "people")} can sign in`, tone: "muted" }, parts: active < users.length ? [{ text: `${users.length - active} deactivated`, tone: "muted" }] : [] };
  });

  const filterState = new UrlFilters({ q: "" });
  const query = $derived(filterState.values.q.trim().toLowerCase());
  const shown = $derived(query ? users.filter((user) => [user.name, user.username, user.email, user.access_level, roleLabel(user.access_level)].some((value) => String(value ?? "").toLowerCase().includes(query))) : users);

  let sheetOpen = $state(false);
  let person = $state<AdminUser | null>(null);
  let formError = $state<string | null>(null);
  let rolesOpen = $state(page.url.hash === "#roles");
  function openPerson(user: AdminUser | null): void { formError = null; person = user; sheetOpen = true; }

  // `?user=ID` opens one person (the command palette and notifications link here).
  let handled: string | null = null;
  $effect(() => {
    const id = page.url.searchParams.get("user");
    if (!id) { handled = null; return; }
    const target = users.find((user) => String(user.id) === id);
    // Only a list that has arrived can say that somebody is gone.
    if (handled === id || (!target && (!usersQuery.isSuccess || usersQuery.isFetching))) return;
    handled = id;
    if (target && !locked(target)) { openPerson(target); return; }
    toast.error(target ? OWNER_ONLY : "User not found");
    forgetLink();
  });
  function forgetLink(): void {
    if (!page.url.searchParams.has("user")) return;
    const url = new URL(page.url.href);
    url.searchParams.delete("user");
    void goto(url, { replace: true, reset: false });
  }

  async function save(payload: AdminUserPayload): Promise<void> {
    formError = null;
    try {
      if (person) await updateMut.mutateAsync({ id: person.id, patch: payload });
      else await createMut.mutateAsync(payload);
      toast.success(person ? "Changes saved" : payload.active === false ? `Added ${payload.name ?? payload.username}` : `${payload.name ?? payload.username} can now sign in`);
      sheetOpen = false;
      forgetLink();
    } catch (err) {
      formError = errorText(err, "The server returned no reason.");
    }
  }

  let pending = $state<ReadonlySet<number | string>>(new Set());
  let refused = $state.raw<{ id: number | string; text: string; onRetry: () => void } | null>(null);
  async function setActive(user: AdminUser, active: boolean): Promise<void> {
    pending = new Set([...pending, user.id]);
    try {
      await updateMut.mutateAsync({ id: user.id, patch: { active } });
      if (refused?.id === user.id) refused = null;
      toast.success(`${active ? "Activated" : "Deactivated"} ${user.username}`);
    } catch (err) {
      refused = { id: user.id, text: `Could not ${active ? "activate" : "deactivate"} ${personName(user)}: ${errorText(err, "the server returned no reason")}`, onRetry: () => void setActive(user, active) };
    } finally {
      pending = new Set([...pending].filter((id) => id !== user.id));
    }
  }

  let deleting = $state<AdminUser | null>(null);
  let deleteOpen = $state(false);
  let deleteError = $state<string | null>(null);
  function askDelete(user: AdminUser): void { deleting = user; deleteError = null; deleteOpen = true; }
  async function remove(): Promise<void> {
    if (!deleting) return;
    try {
      await deleteMut.mutateAsync(deleting.id);
      toast.success(`Deleted ${deleting.username}`);
      deleteOpen = false;
      if (person?.id === deleting.id) { sheetOpen = false; forgetLink(); }
    } catch (err) {
      deleteError = `Could not delete ${deleting.username}: ${errorText(err, "the server returned no reason")}`;
    }
  }

  let wipeOpen = $state(false);
  let wipeError = $state<string | null>(null);
  const others = $derived(plural(Math.max(0, users.length - 1), "account", "accounts"));
  async function wipe(): Promise<void> {
    wipeError = null;
    try {
      const { removed } = await wipeMut.mutateAsync();
      toast.success(`${plural(removed, "account", "accounts")} removed`);
      wipeOpen = false;
    } catch (err) {
      wipeError = errorText(err, "The accounts were not deleted.");
    }
  }
</script>

<PageShell title="People" description="Who can sign in to this console." {verdict} phoneVerdict="hidden" inlineActions>
  {#snippet actions()}
    <Button variant="ghost" onclick={() => (rolesOpen = true)} class={canManage && actorIsOwner ? "max-sm:hidden" : undefined}>Roles</Button>
    {#if canManage && actorIsOwner}
      <DropdownMenu.Root>
        <DropdownMenu.Trigger>{#snippet child({ props })}<Button {...props} variant="ghost" size="icon" class="pointer-coarse:h-11 pointer-coarse:w-11" aria-label="More actions"><Ellipsis class="h-4 w-4" aria-hidden="true" /></Button>{/snippet}</DropdownMenu.Trigger>
        <DropdownMenu.Content align="end" class="w-64">
          <DropdownMenu.Item class="sm:hidden" onclick={() => (rolesOpen = true)}><UserRoundKey aria-hidden="true" />Roles</DropdownMenu.Item>
          <DropdownMenu.Item disabled={users.length <= 1} onclick={() => { wipeError = null; wipeOpen = true; }}><Trash2 aria-hidden="true" />Delete every other account…</DropdownMenu.Item>
        </DropdownMenu.Content>
      </DropdownMenu.Root>
    {/if}
    {#if canManage}<Button onclick={() => openPerson(null)}><Plus class="h-4 w-4" aria-hidden="true" />Add person</Button>{/if}
  {/snippet}

  {#if !canManage && !usersQuery.isError}<ReadOnly needs="users.manage" />{/if}
  <!-- Only about a list that has rows: an empty answer says so once, below. -->
  {#if usersQuery.isSuccess && users.length > 0 && !hasOwner}
    <Notice tone="warning" title="No active account is the owner" description={`Agents follow only the owner's room messages. ${canManage ? "Open the right person and choose the role Owner." : "An admin can choose one here."}`} />
  {/if}
  {#if users.length}<Toolbar bind:search={filterState.values.q} searchPlaceholder="Search people" count={query ? `${shown.length} of ${users.length}` : undefined} />{/if}
  <PeopleList
    people={shown}
    loading={usersQuery.isLoading}
    error={usersQuery.isError ? loadFailure(usersQuery.error, "Could not load people") : null}
    onRetry={() => void usersQuery.refetch()}
    filtered={query !== ""}
    onClearFilters={() => filterState.clear()}
    {canManage} {locked} {pending} {refused}
    me={$authStore.user?.id}
    onOpen={openPerson} onActive={(user, active) => void setActive(user, active)} onDelete={askDelete}
  />
</PageShell>

<PersonSheet open={sheetOpen} onOpenChange={(next) => { sheetOpen = next; if (!next) forgetLink(); }} {person} {canGrantOwner} submitting={createMut.isPending || updateMut.isPending} serverError={formError} onSubmit={save} onDelete={askDelete} />
<RolesSheet open={rolesOpen} onOpenChange={(next) => (rolesOpen = next)} />
<ConfirmDialog
  bind:open={deleteOpen}
  title={`Delete ${deleting ? personName(deleting) : "this person"}?`}
  description="Their sign-in, open sessions and passkeys go at once. This cannot be undone."
  confirmLabel="Delete person"
  destructive
  busy={deleteMut.isPending}
  error={deleteError}
  onConfirm={remove}
/>
<ConfirmDialog
  bind:open={wipeOpen}
  title="Delete every other account?"
  description={`Deletes ${others}, other owners included, with their sessions and passkeys. Only yours stays. This cannot be undone.`}
  confirmLabel={`Delete ${others}`}
  busyLabel="Deleting…"
  requireText="WIPE"
  requireTextLabel="Type to confirm"
  destructive
  busy={wipeMut.isPending}
  error={wipeError}
  onConfirm={wipe}
/>
