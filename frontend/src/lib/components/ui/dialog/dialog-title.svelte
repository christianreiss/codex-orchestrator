<script lang="ts">
  import { Dialog as DialogPrimitive } from "bits-ui";
  import { cn } from "#lib/utils/cn.ts";

  type Props = DialogPrimitive.TitleProps;
  let { class: className, ...rest }: Props = $props();
</script>

<DialogPrimitive.Title
  class={cn("text-title", className)}
  {...rest}
/>
