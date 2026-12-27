<script lang="ts">
  /** Header actions: the one primary "Add host" with Quick VM beside it, and access review as an icon (inside the menu on phones). */
  import Plus from "@lucide/svelte/icons/plus";
  import ChevronDown from "@lucide/svelte/icons/chevron-down";
  import Rocket from "@lucide/svelte/icons/rocket";
  import ShieldQuestionMark from "@lucide/svelte/icons/shield-question-mark";
  import { IconAction } from "#lib/components/page/index.ts";
  import * as DropdownMenu from "#lib/components/ui/dropdown-menu/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { cn } from "#lib/utils/cn.ts";

  /** `first`: no host yet, so the empty list offers "Add host" and the header does not say it a second time. */
  type Props = { first?: boolean; onAdd: () => void; onQuickVm: () => void; onReviewAccess: () => void };
  let { first = false, onAdd, onQuickVm, onReviewAccess }: Props = $props();
  // Each action is offered to the roles whose route accepts it: registering needs hosts.security_transition, Quick VM hosts.manage, reviewing access hosts.activate_insecure.
  const canAdd = $derived($authStore.can("hosts.security_transition") && !first);
  const canQuick = $derived($authStore.can("hosts.manage"));
  const canReview = $derived($authStore.can("hosts.activate_insecure") || $authStore.can("hosts.read"));
  // The menu holds only what the button beside it does not do. Without Quick VM that is Host access, on phones alone.
  const caret = $derived(canQuick ? "" : canReview ? "sm:hidden" : null);
</script>

{#if canReview}<IconAction label="Host access" onclick={onReviewAccess} class={canAdd ? "max-sm:hidden" : undefined}><ShieldQuestionMark aria-hidden="true" /></IconAction>{/if}

{#if canAdd}
  <div class="inline-flex">
    <Button class={caret === null ? undefined : caret ? "max-sm:rounded-r-none" : "rounded-r-none"} onclick={onAdd}><Plus class="h-4 w-4" /> Add host</Button>
    {#if caret !== null}
      <DropdownMenu.Root>
        <DropdownMenu.Trigger>
          {#snippet child({ props })}
            <Button {...props} class={cn("rounded-l-none border-l border-primary-foreground/20 px-1.5", caret)} ><ChevronDown class="h-4 w-4" aria-hidden="true" />{#if canQuick}<span class={canReview ? "sr-only max-sm:hidden" : "sr-only"}>More ways to add a host</span>{/if}{#if canReview}<span class="sr-only sm:hidden">More</span>{/if}</Button>
          {/snippet}
        </DropdownMenu.Trigger>
        <DropdownMenu.Content align="end" class="w-56">
          {#if canQuick}<DropdownMenu.Item onclick={onQuickVm}><Rocket class="h-4 w-4" /> Quick VM</DropdownMenu.Item>{/if}
          <!-- Phones keep one action group in the title row. -->
          {#if canReview}<DropdownMenu.Item class="sm:hidden" onclick={onReviewAccess}><ShieldQuestionMark class="h-4 w-4" /> Host access</DropdownMenu.Item>{/if}
        </DropdownMenu.Content>
      </DropdownMenu.Root>
    {/if}
  </div>
{:else if canQuick}
  <Button variant={first ? "outline" : "default"} onclick={onQuickVm}><Rocket class="h-4 w-4" /> Quick VM</Button>
{/if}
