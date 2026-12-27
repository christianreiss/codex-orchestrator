<script lang="ts">
  import type { HTMLAttributes } from "svelte/elements";
  import type { Snippet } from "svelte";
  import { cn } from "#lib/utils/cn.ts";
  type Props = HTMLAttributes<HTMLTableElement> & {
    class?: string;
    regionLabel?: string;
    /**
     * Keep the column names in view. From xl the page itself scrolls and the header docks under the
     * page's own header (`--page-top`, set by PageShell); narrower, the region scrolls sideways and
     * the column names scroll away with the rows.
     */
    stickyHeader?: boolean;
    children?: Snippet;
  };
  let { class: className, regionLabel = "Table", stickyHeader = false, children, ...rest }: Props = $props();
</script>

<!-- Scrollable region: keyboard users need focus to scroll it (axe scrollable-region-focusable). -->
<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
<div
  class={cn("relative min-w-0 max-w-full w-full overflow-x-auto [--thead-top:0px]", stickyHeader && "xl:overflow-visible xl:[--thead-top:var(--page-top,0px)]")}
  tabindex="0"
  role="region"
  aria-label={regionLabel}
>
  <table class={cn("w-full caption-bottom text-body", className)} {...rest}>
    {@render children?.()}
  </table>
</div>
