import { tv } from "#lib/utils/cn.ts";
import Root from "./alert.svelte";
import Title from "./alert-title.svelte";
import Description from "./alert-description.svelte";
import type { VariantProps } from "tailwind-variants/lite";

export const alertVariants = tv({
  base: "relative w-full rounded-lg px-4 py-3 [&>svg~*]:pl-7 [&>svg]:absolute [&>svg]:left-4 [&>svg]:top-3.5 [&>svg]:h-4 [&>svg]:w-4 [&>svg]:text-foreground",
  variants: {
    variant: {
      default: "bg-muted text-foreground",
      destructive:
        "bg-destructive-muted text-destructive-muted-foreground [&>svg]:text-destructive",
      warning: "bg-warning-muted text-warning-muted-foreground [&>svg]:text-warning",
      info: "bg-info-muted text-info-muted-foreground [&>svg]:text-info",
    },
  },
  defaultVariants: { variant: "default" },
});

export type AlertVariant = VariantProps<typeof alertVariants>["variant"];
export {
  Root,
  Title,
  Description,
  Root as Alert,
  Title as AlertTitle,
  Description as AlertDescription,
};
