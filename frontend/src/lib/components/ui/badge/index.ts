import { tv } from "#lib/utils/cn.ts";
import Root from "./badge.svelte";
import type { VariantProps } from "tailwind-variants/lite";

export const badgeVariants = tv({
  base: "inline-flex min-h-5 items-center gap-1 rounded-sm px-1.5 py-0.5 text-caption font-medium",
  variants: {
    variant: {
      default: "bg-primary text-primary-foreground",
      secondary: "bg-secondary text-secondary-foreground",
      destructive: "bg-destructive text-destructive-foreground",
      /** The muted destructive pair, matching the soft success/warning/info badges. */
      danger: "bg-destructive-muted text-destructive-muted-foreground",
      outline: "bg-secondary/70 text-muted-foreground",
      success: "bg-success-muted text-success-muted-foreground",
      warning: "bg-warning-muted text-warning-muted-foreground",
      info: "bg-info-muted text-info-muted-foreground",
      /** A count or word that waits for the operator (operator rule C1); nothing else is filled amber. */
      attention: "min-w-5 justify-center rounded-full bg-attention font-semibold tabular-nums text-attention-foreground",
    },
  },
  defaultVariants: { variant: "default" },
});

export type BadgeVariant = VariantProps<typeof badgeVariants>["variant"];
export { Root, Root as Badge };
