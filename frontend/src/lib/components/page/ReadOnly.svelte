<script lang="ts">
  /** Said once at the top of what an operator may look at but not change, with the permission that is missing. */
  import Lock from "@lucide/svelte/icons/lock";
  import { cn } from "#lib/utils/cn.ts";
  let { needs, class: className }: { needs: string; class?: string } = $props();
</script>

<p class={cn("flex items-center gap-1.5 text-body-sm text-muted-foreground", className)}><Lock class="h-3.5 w-3.5 shrink-0" aria-hidden="true" /><span>Read only. Changes need <code class="font-mono text-caption">{needs}</code>.</span></p>
