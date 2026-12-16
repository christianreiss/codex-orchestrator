<script lang="ts">
  /**
   * A row of key figures (`Figure`): label above, value large, one optional line under it. It wraps
   * at narrow widths and stays left-aligned; no tiles, no borders (VIS-5, operator decision
   * 2026-12-16 for the Accounts summary and the quota pace facts).
   */
  import type { Snippet } from "svelte";
  import { cn } from "#lib/utils/cn.ts";

  let { label, testId, class: className, children }: { label?: string; testId?: string; class?: string; children: Snippet } = $props();
</script>

<dl class={cn("flex flex-wrap items-start gap-x-10 gap-y-3", className)} aria-label={label} data-testid={testId}>
  {@render children()}
</dl>
