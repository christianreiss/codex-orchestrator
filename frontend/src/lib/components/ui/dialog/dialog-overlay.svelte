<script lang="ts">
  import { Dialog as DialogPrimitive } from "bits-ui";
  import { cn } from "#lib/utils/cn.ts";

  type Props = DialogPrimitive.OverlayProps;
  let { class: className, ...rest }: Props = $props();
</script>

<DialogPrimitive.Overlay
  class={cn(
    "fixed inset-0 z-50 bg-black/45 backdrop-blur-[2px] data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0", // slop-ok: modal scrim, not a glass surface
    className,
  )}
  {...rest}
/>
