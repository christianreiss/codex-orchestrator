<script lang="ts">
  /**
   * The first frame of a visit, while the session is read and the shell loads: the canvas, the empty page
   * and the mark where the shell will have them, so nothing moves when it arrives. A word comes only when
   * it takes long.
   */
  import BrandMark from "#lib/components/brand/BrandMark.svelte";
  import { cn } from "#lib/utils/cn.ts";
  import { shellLayout } from "./shell.svelte";

  let late = $state(false);
  $effect(() => {
    const timer = setTimeout(() => (late = true), 1000);
    return () => clearTimeout(timer);
  });
</script>

<div class="flex h-full bg-canvas">
  <div class={cn("hidden shrink-0 px-3 md:block", shellLayout.rail ? "w-[3.75rem]" : "w-60")}>
    <span class="grid h-14 w-9 place-items-center"><BrandMark class="h-7 w-7" /></span>
  </div>
  <div role="status" class="grid min-w-0 flex-1 place-content-center justify-items-center gap-3 bg-background text-body-sm text-muted-foreground md:my-2 md:mr-2 md:rounded-xl md:shadow-panel">
    <BrandMark class="md:hidden" />
    <p class="min-h-5">{late ? "Loading…" : ""}</p>
  </div>
</div>
