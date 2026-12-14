<script lang="ts">
  /**
   * One engine's block inside "Per-host exceptions": a badge, the override rows
   * (children, since they carry mutation wiring).
   */
  import { engineLabel } from "#lib/constants/engines.ts";
  import EngineBadge from "./EngineBadge.svelte";
  import type { Snippet } from "svelte";
  import type { HostEngine } from "#lib/api/types.ts";

  type Props = { engine: HostEngine; children: Snippet };
  let { engine, children }: Props = $props();
</script>

<section aria-label={`${engineLabel(engine)} engine overrides`} class="min-w-0">
  <div class="mb-1 flex items-center justify-between gap-2">
    <EngineBadge {engine} />
  </div>
  {@render children()}
</section>
