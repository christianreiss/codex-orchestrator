<script lang="ts">
  /** Frames the map anew when its layers or its owners change; the first view is the map's own. */
  import { untrack } from "svelte";
  import { useSvelteFlow, type FitViewOptions, type Viewport } from "@xyflow/svelte";
  import { motionMs } from "#lib/utils/motion.ts";

  /** `start`: go there instead of showing everything. */
  let { shape, fit, start }: { shape: string; fit: FitViewOptions; start?: Viewport } = $props();
  const flow = useSvelteFlow();
  let framed = untrack(() => shape);

  $effect(() => {
    if (shape === framed) return;
    framed = shape;
    const duration = motionMs(250);
    if (start) void flow.setViewport(start, { duration });
    else void flow.fitView({ ...fit, duration });
  });
</script>
