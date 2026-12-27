<script lang="ts">
  /** A project tab's own action, drawn beside the project's name; `menu` adds items to the More menu. */
  import type { Snippet } from "svelte";
  import { useProjectFrame } from "./project-frame.svelte.ts";

  let { children, menu }: { children?: Snippet; menu?: Snippet } = $props();
  const frame = useProjectFrame();
  $effect(() => {
    const own = children;
    frame.action = own;
    return () => { if (frame.action === own) frame.action = undefined; };
  });
  $effect(() => {
    const own = menu;
    frame.menu = own;
    return () => { if (frame.menu === own) frame.menu = undefined; };
  });
</script>
