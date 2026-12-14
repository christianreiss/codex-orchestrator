<script lang="ts">
  /**
   * The destructive last block of the Access page: collapsed until asked for.
   * Owner only (the server refuses everyone else): it deletes every account
   * except the caller's, other owners included.
   */
  import { toast } from "svelte-sonner";
  import Trash from "@lucide/svelte/icons/trash";
  import ChevronDown from "@lucide/svelte/icons/chevron-down";
  import { Button } from "#lib/components/ui/button/index.ts";
  import * as Collapsible from "#lib/components/ui/collapsible/index.ts";
  import { Section } from "#lib/components/page/index.ts";
  import WipeUsersDialog from "./WipeUsersDialog.svelte";
  import { createUsersQuery, createWipeUsersMutation } from "#lib/api/users.ts";
  import { authStore } from "#lib/stores/auth.ts";

  const isOwner = $derived($authStore.can("users.manage") && String($authStore.user?.access_level ?? "").toLowerCase() === "owner");
  const usersQuery = createUsersQuery();
  const wipeMut = createWipeUsersMutation();
  const total = $derived(usersQuery.data?.length ?? 0);
  /** Every account but the caller's. */
  const others = $derived(Math.max(0, total - 1));
  const accounts = (n: number) => `${n} ${n === 1 ? "account" : "accounts"}`;

  let expanded = $state(false);
  let wipeOpen = $state(false);

  async function confirmWipe() {
    try {
      const { removed } = await wipeMut.mutateAsync();
      toast.success(`${accounts(removed)} removed`);
      wipeOpen = false;
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Wipe failed");
    }
  }
</script>

{#if isOwner}
  <Collapsible.Root bind:open={expanded}>
    <Section id="danger-zone" danger title="Danger zone" description="Irreversible actions on people.">
      {#snippet actions()}
        <Collapsible.Trigger>
          {#snippet child({ props })}
            <Button {...props} variant="ghost" size="sm">
              {expanded ? "Hide" : "Show"}
              <ChevronDown class={expanded ? "h-4 w-4 rotate-180" : "h-4 w-4"} />
            </Button>
          {/snippet}
        </Collapsible.Trigger>
      {/snippet}
      <Collapsible.Content>
        <div class="flex flex-wrap items-center justify-between gap-3 pt-1">
          <p class="max-w-xl text-body-sm text-muted-foreground">
            Permanently delete every other admin account (yours stays), other owners included, with their sessions,
            passkeys and password resets. {usersQuery.data ? `${accounts(others)} would go.` : ""} This cannot be undone.
          </p>
          <Button variant="destructive" onclick={() => (wipeOpen = true)} disabled={!usersQuery.data || total <= 1}>
            <Trash class="h-4 w-4" />Delete every other admin account…
          </Button>
        </div>
      </Collapsible.Content>
    </Section>
  </Collapsible.Root>

  <WipeUsersDialog open={wipeOpen} count={others} onOpenChange={(o) => (wipeOpen = o)} submitting={wipeMut.isPending} onConfirm={confirmWipe} />
{/if}
