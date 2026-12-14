<script lang="ts">
  /** Header actions: one primary "Add host" (with Quick VM beside it) and a "More" menu for access review (inside the Add menu on phones). Provider credentials are added under Providers > Accounts. */
  import Plus from "@lucide/svelte/icons/plus";
  import ChevronDown from "@lucide/svelte/icons/chevron-down";
  import Rocket from "@lucide/svelte/icons/rocket";
  import Ellipsis from "@lucide/svelte/icons/ellipsis";
  import ShieldAlert from "@lucide/svelte/icons/shield-alert";
  import * as DropdownMenu from "#lib/components/ui/dropdown-menu/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { authStore } from "#lib/stores/auth.ts";

  type Props = { onAdd: () => void; onQuickVm: () => void; onReviewAccess: () => void };
  let { onAdd, onQuickVm, onReviewAccess }: Props = $props();
  // Each action is offered to the roles whose route accepts it: registering needs hosts.security_transition, Quick VM hosts.manage, reviewing access hosts.activate_insecure.
  const canAdd = $derived($authStore.can("hosts.security_transition"));
  const canQuick = $derived($authStore.can("hosts.manage"));
  const canReview = $derived($authStore.can("hosts.activate_insecure") || $authStore.can("hosts.read"));
</script>

{#if canReview}
<DropdownMenu.Root>
  <DropdownMenu.Trigger>
    {#snippet child({ props })}
      <Button {...props} variant="outline" aria-label="More host actions" class={canAdd ? "max-sm:hidden" : ""}><Ellipsis class="h-4 w-4" /> More</Button>
    {/snippet}
  </DropdownMenu.Trigger>
  <DropdownMenu.Content align="end" class="w-60">
    <DropdownMenu.Item onclick={onReviewAccess}><ShieldAlert class="h-4 w-4" /> Review access</DropdownMenu.Item>
  </DropdownMenu.Content>
</DropdownMenu.Root>
{/if}

{#if canAdd}
<div class="inline-flex">
  <Button class="rounded-r-none" onclick={onAdd}><Plus class="h-4 w-4" /> Add host</Button>
  <DropdownMenu.Root>
    <DropdownMenu.Trigger>
      {#snippet child({ props })}
        <Button {...props} class="rounded-l-none border-l border-primary-foreground/25 px-2" aria-label="More ways to add a host">
          <ChevronDown class="h-4 w-4" />
        </Button>
      {/snippet}
    </DropdownMenu.Trigger>
    <DropdownMenu.Content align="end" class="w-56">
      <DropdownMenu.Item onclick={onAdd}><Plus class="h-4 w-4" /> Add host</DropdownMenu.Item>
      {#if canQuick}<DropdownMenu.Item onclick={onQuickVm}><Rocket class="h-4 w-4" /> Quick VM</DropdownMenu.Item>{/if}
      <!-- Phones fold "More" into this menu, so the title row keeps one action group. -->
      {#if canReview}
        <DropdownMenu.Separator class="sm:hidden" />
        <DropdownMenu.Item class="sm:hidden" onclick={onReviewAccess}><ShieldAlert class="h-4 w-4" /> Review access</DropdownMenu.Item>
      {/if}
    </DropdownMenu.Content>
  </DropdownMenu.Root>
</div>
{:else if canQuick}
  <Button onclick={onQuickVm}><Rocket class="h-4 w-4" /> Quick VM</Button>
{/if}
