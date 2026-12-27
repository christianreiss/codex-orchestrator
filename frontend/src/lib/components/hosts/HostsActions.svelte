<script lang="ts">
  /** Header actions: who is let in, and the one primary "Add host" with the rarer things in the menu beside it. On phones all of it is in that menu. */
  import { goto } from "$app/navigation";
  import { resolve } from "$app/paths";
  import Plus from "@lucide/svelte/icons/plus";
  import ChevronDown from "@lucide/svelte/icons/chevron-down";
  import Rocket from "@lucide/svelte/icons/rocket";
  import Settings from "@lucide/svelte/icons/settings";
  import ShieldQuestionMark from "@lucide/svelte/icons/shield-question-mark";
  import * as DropdownMenu from "#lib/components/ui/dropdown-menu/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { authStore } from "#lib/stores/auth.ts";

  /** `first`: no host yet, so the empty list offers "Add host" and the header does not say it a second time. */
  type Props = { first?: boolean; onAdd: () => void; onQuickVm: () => void; onReviewAccess: () => void };
  let { first = false, onAdd, onQuickVm, onReviewAccess }: Props = $props();
  // Each action is offered to the roles whose route accepts it: registering needs hosts.security_transition, Quick VM hosts.manage, reviewing access hosts.activate_insecure.
  const canAdd = $derived($authStore.can("hosts.security_transition") && !first);
  const canQuick = $derived($authStore.can("hosts.manage"));
  const canReview = $derived($authStore.can("hosts.activate_insecure") || $authStore.can("hosts.read"));
</script>

{#if canReview}<Button variant="outline" class={canAdd ? "max-sm:hidden" : undefined} onclick={onReviewAccess}>Host access</Button>{/if}

{#if canAdd}
  <div class="inline-flex">
    <Button class="rounded-r-none" onclick={onAdd}><Plus class="h-4 w-4" /> Add host</Button>
    <DropdownMenu.Root>
      <DropdownMenu.Trigger>
        {#snippet child({ props })}<Button {...props} class="rounded-l-none border-l border-primary-foreground/20 px-1.5" aria-label="More" title="More"><ChevronDown class="h-4 w-4" aria-hidden="true" /></Button>{/snippet}
      </DropdownMenu.Trigger>
      <DropdownMenu.Content align="end" class="w-56">
        {#if canQuick}<DropdownMenu.Item onclick={onQuickVm}><Rocket class="h-4 w-4" /> Quick VM</DropdownMenu.Item>{/if}
        <!-- Phones keep one action group in the title row. -->
        {#if canReview}<DropdownMenu.Item class="sm:hidden" onclick={onReviewAccess}><ShieldQuestionMark class="h-4 w-4" /> Host access</DropdownMenu.Item>{/if}
        <DropdownMenu.Item onSelect={() => void goto(resolve("settings?group=hosts"))}><Settings class="h-4 w-4" /> Host settings</DropdownMenu.Item>
      </DropdownMenu.Content>
    </DropdownMenu.Root>
  </div>
{:else if canQuick}
  <Button variant={first ? "outline" : "default"} onclick={onQuickVm}><Rocket class="h-4 w-4" /> Quick VM</Button>
{/if}
