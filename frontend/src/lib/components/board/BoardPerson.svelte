<script lang="ts">
  /** Who somebody on the board is, as a small round mark before the name: an agent's engine, or a person's initials. */
  import Initials from "#lib/components/access/Initials.svelte";
  import EngineMark from "#lib/components/engines/EngineMark.svelte";
  import { cn } from "#lib/utils/cn.ts";
  import { principalName } from "./board-model.ts";

  type Props = { id: string | null; members: readonly { id: string; name: string; engine?: string }[] | undefined; class?: string };
  let { id, members, class: className }: Props = $props();
  const engine = $derived(members?.find((entry) => entry.id === id)?.engine);
</script>

{#if engine}<span class={cn("grid h-6 w-6 shrink-0 place-items-center rounded-full bg-secondary", className)} aria-hidden="true"><EngineMark {engine} class="h-3.5 w-3.5" /></span>
{:else}<Initials name={principalName(id, members)} quiet class={cn("h-6 w-6", className)} />{/if}
