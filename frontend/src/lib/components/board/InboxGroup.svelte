<script lang="ts" generics="T">
  /** Questions of one kind on the Questions page: a tinted heading that counts, then the entries with a hairline between them. */
  import type { Snippet } from "svelte";
  import { flip } from "svelte/animate";
  import { fade } from "svelte/transition";
  import { motionMs } from "#lib/utils/motion.ts";

  type Props = {
    title: string;
    entries: readonly T[];
    key: (entry: T) => string;
    counted?: boolean;
    children: Snippet<[T]>;
  };
  let { title, entries, key, counted = true, children }: Props = $props();
  const uid = $props.id();
</script>

{#if entries.length}
  <section aria-labelledby={uid}>
    <h2 id={uid} class="-mx-3 rounded-md bg-muted px-3 py-1.5 text-body-sm font-semibold">{title}{#if counted}{" "}<span class="ml-1 font-normal tabular-nums text-muted-foreground">{entries.length}</span>{/if}</h2>
    <ul class="divide-y">
      {#each entries as entry (key(entry))}
        <li class="py-5" animate:flip={{ duration: motionMs(200) }} out:fade={{ duration: motionMs(150) }}>{@render children(entry)}</li>
      {/each}
    </ul>
  </section>
{/if}
