<script lang="ts">
  /** A person as a round mark with their initials. Decorative: the name always stands beside it. */
  import { cn } from "#lib/utils/cn.ts";
  let { name, quiet = false, class: className }: { name: string; /** Somebody who cannot sign in. */ quiet?: boolean; class?: string } = $props();
  const initials = $derived(name.split(/\s+/).filter(Boolean).slice(0, 2).map((word) => word[0]!).join("").toUpperCase() || "?");
</script>

<span class={cn("grid h-8 w-8 shrink-0 select-none place-items-center rounded-full text-caption font-semibold leading-none", quiet ? "bg-secondary text-muted-foreground" : "bg-accent text-accent-foreground", className)} aria-hidden="true">{initials}</span>
