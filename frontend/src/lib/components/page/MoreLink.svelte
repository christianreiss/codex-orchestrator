<script lang="ts">
  /** The quiet way from a section to the page that owns it: "All agents" at the right of its heading. */
  import ChevronRight from "@lucide/svelte/icons/chevron-right";
  let { href, label }: { href: string; label: string } = $props();
</script>

<a {href} class="group/more inline-flex items-center gap-0.5 whitespace-nowrap rounded-md py-1 pl-2 text-body-sm font-medium text-muted-foreground outline-hidden transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:-my-2.5 pointer-coarse:min-h-11">{label}<ChevronRight class="h-4 w-4 transition-transform duration-operator group-hover/more:translate-x-0.5" aria-hidden="true" /></a>
