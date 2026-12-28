<script lang="ts">
  /** The bar of a chat page: on a phone the way back to the list, then the page's name and its actions. */
  import List from "@lucide/svelte/icons/panel-left";
  import type { Snippet } from "svelte";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { chatUi } from "./state.svelte.ts";

  let { title, actions }: { title: string; actions?: Snippet } = $props();
</script>

<header class="flex min-h-13 shrink-0 items-center gap-2 px-3 pt-[env(safe-area-inset-top)] md:px-6">
  <Button variant="ghost" size="icon" class="-ml-1 md:hidden pointer-coarse:h-11 pointer-coarse:w-11" aria-label="All conversations" onclick={() => (chatUi.list = true)}><List class="h-5 w-5" aria-hidden="true" /></Button>
  <h1 class="min-w-0 flex-1 truncate text-h3">{title}</h1>
  {@render actions?.()}
</header>
