<script lang="ts">
  import MutationNotice from "#lib/components/feedback/MutationNotice.svelte";
  import { Dialog as SheetPrimitive } from "bits-ui";
  import X from "@lucide/svelte/icons/x";
  import type { Snippet } from "svelte";
  import { cn } from "#lib/utils/cn.ts";
  import { firstControl } from "#lib/utils/first-focus.ts";
  import { returnFocus } from "#lib/utils/restore-focus.ts";
  import Overlay from "./sheet-overlay.svelte";
  import { sheetVariants, type SheetSide } from "./index";

  type Props = SheetPrimitive.ContentProps & {
    side?: SheetSide;
    children?: Snippet;
    /** For a sheet that is read before anything is changed: it takes the focus even when a field comes first. */
    focusSelf?: boolean;
  };
  let { class: className, side = "right", children, focusSelf = false, onOpenAutoFocus, onCloseAutoFocus, ref = $bindable(null), ...rest }: Props = $props();

  let opener: HTMLElement | null = null;

  const FIELD = "input, select, textarea, [role=combobox], [role=radio], [role=slider]";

  /**
   * A form starts in its first field. Every other sheet takes the focus itself, not its first small button: a screen
   * reader begins at the title, no info mark pops open, and one Escape closes the sheet.
   */
  function takeFocus(event: Event): void {
    opener = document.activeElement as HTMLElement | null;
    onOpenAutoFocus?.(event);
    if (event.defaultPrevented || !ref) return;
    event.preventDefault();
    const first = firstControl(ref);
    (!focusSelf && first?.matches(FIELD) ? first : ref).focus({ preventScroll: true });
  }
</script>

<SheetPrimitive.Portal>
  <Overlay />
  <SheetPrimitive.Content bind:ref class={cn(sheetVariants({ side }), className)} onOpenAutoFocus={takeFocus} onCloseAutoFocus={(event) => { onCloseAutoFocus?.(event); if (!event.defaultPrevented) returnFocus(opener); }} {...rest}>
    <MutationNotice modal />
    {@render children?.()}
    <SheetPrimitive.Close
      class="absolute right-4 top-4 flex h-8 w-8 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:pointer-events-none"
    >
      <X class="h-4 w-4" />
      <span class="sr-only">Close</span>
    </SheetPrimitive.Close>
  </SheetPrimitive.Content>
</SheetPrimitive.Portal>
