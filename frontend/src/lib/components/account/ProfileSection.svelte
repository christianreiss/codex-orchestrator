<script lang="ts">
  /**
   * Who is signed in, as the header above the account tabs. Read-only: the API
   * offers no self-service profile edit, so there is nothing to put in a tab.
   * The role reads as People writes it.
   */
  import RoleBadge from "#lib/components/users/RoleBadge.svelte";
  import { authStore } from "#lib/stores/auth.ts";

  const user = $derived($authStore.user);
  const roles = $derived($authStore.roles);
  const identity = $derived([user?.username, user?.email].filter(Boolean) as string[]);
</script>

{#if user?.name || identity.length || roles.length}
  <div class="flex flex-wrap items-center gap-x-3 gap-y-1" aria-label="Signed in as">
    {#if user?.name}<p class="min-w-0 break-words text-h2">{user.name}</p>{/if}
    {#each roles as role (role)}<RoleBadge {role} />{/each}
    {#if identity.length}
      <p class="w-full min-w-0 break-words text-body-sm text-muted-foreground">{identity.join(" · ")}</p>
    {/if}
  </div>
{/if}
