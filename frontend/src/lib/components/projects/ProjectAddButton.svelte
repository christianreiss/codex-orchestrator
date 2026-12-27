<script lang="ts">
  /** A project tab's "New …" button. Beside the project's name a phone has no room for words, so only the plus shows there. */
  import type { HTMLButtonAttributes } from "svelte/elements";
  import ChevronDown from "@lucide/svelte/icons/chevron-down";
  import Plus from "@lucide/svelte/icons/plus";
  import { Button } from "#lib/components/ui/button/index.ts";

  let { label, title = label, choices = false, ...rest }: { label: string; title?: string; /** It opens a menu of what to add. */ choices?: boolean } & Omit<HTMLButtonAttributes, "children" | "class" | "title"> = $props();
</script>

<Button {...rest} {title} class="max-sm:w-11 max-sm:px-0"><Plus class="h-4 w-4" aria-hidden="true" /><span class="max-sm:sr-only">{label}</span>{#if choices}<ChevronDown class="-mr-0.5 h-3.5 w-3.5 max-sm:hidden" aria-hidden="true" />{/if}</Button>
