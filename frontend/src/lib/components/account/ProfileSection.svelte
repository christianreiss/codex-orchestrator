<script lang="ts">
  /** Who is signed in. Read-only: names and roles are changed under People. */
  import Initials from "#lib/components/access/Initials.svelte";
  import { roleLabel } from "#lib/components/users/roles.ts";
  import { authStore } from "#lib/stores/auth.ts";

  const user = $derived($authStore.user);
  const name = $derived(user?.name?.trim() || user?.username || "");
  const facts = $derived([...$authStore.roles.map(roleLabel), user?.name?.trim() ? user.username : null, user?.email].filter(Boolean).join(" · "));
</script>

{#if name}
  <div class="flex min-w-0 items-center gap-4" role="group" aria-label="Signed in as">
    <Initials {name} class="h-14 w-14 text-h1" />
    <div class="min-w-0">
      <p class="text-h2 [overflow-wrap:anywhere]">{name}</p>
      <p class="text-body-sm text-muted-foreground [overflow-wrap:anywhere]">{facts}</p>
    </div>
  </div>
{/if}
