<script lang="ts">
  import { Dialog as SheetPrimitive } from "bits-ui";
  import { cn } from "#lib/utils/cn.ts";

  type Props = SheetPrimitive.TitleProps;
  let { class: className, ...rest }: Props = $props();
</script>

<SheetPrimitive.Title class={cn("text-title text-foreground", className)} {...rest} />
