<script lang="ts">
  /** Who answers: the engine's logo or a key, its name, and in the quiet line only what is not the usual. */
  import KeyRound from "@lucide/svelte/icons/key-round";
  import EngineMark from "#lib/components/engines/EngineMark.svelte";
  import type { ApiBackendEngine } from "#lib/api/types.ts";

  let { engine, title, detail }: { engine: ApiBackendEngine | null; title: string; detail?: string } = $props();
</script>

<span class="flex min-w-0 items-start gap-2">
  {#if engine}<EngineMark {engine} class="mt-[0.1875rem]" />{:else}<KeyRound class="mt-[0.1875rem] h-4 w-4 shrink-0" aria-hidden="true" />{/if}
  <span class="min-w-0">
    <span class="block text-body [overflow-wrap:anywhere]">{title}</span>
    {#if detail}<span class="block text-body-sm text-muted-foreground [overflow-wrap:anywhere]">{detail}</span>{/if}
  </span>
</span>
