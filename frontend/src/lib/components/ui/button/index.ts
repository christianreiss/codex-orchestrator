import { tv } from "#lib/utils/cn.ts";
import Root from "./button.svelte";
import type { VariantProps } from "tailwind-variants/lite";

export const buttonVariants = tv({
  base: "inline-flex items-center justify-center gap-1.5 max-w-full whitespace-normal rounded-md text-body font-medium ring-offset-background transition-[color,background-color,border-color,box-shadow,transform] duration-operator ease-operator active:scale-[0.97] focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-50 [&>svg]:shrink-0",
  variants: {
    variant: {
      default: "bg-primary text-primary-foreground shadow-hairline hover:bg-primary/90",
      destructive: "bg-destructive text-destructive-foreground shadow-hairline hover:bg-destructive/90",
      outline: "border border-border bg-card text-foreground shadow-hairline hover:border-input/60 hover:bg-muted",
      secondary: "bg-secondary text-secondary-foreground hover:bg-secondary/70",
      ghost: "text-muted-foreground hover:bg-secondary hover:text-foreground",
      link: "text-primary underline-offset-4 hover:underline active:scale-100",
    },
    size: {
      default: "min-h-9 px-3.5 py-1.5",
      sm: "min-h-8 px-2.5 py-1 text-body-sm",
      lg: "min-h-11 px-5 text-body-lg",
      icon: "h-9 w-9",
      "icon-sm": "h-8 w-8",
    },
  },
  defaultVariants: {
    variant: "default",
    size: "default",
  },
});

export type ButtonVariant = VariantProps<typeof buttonVariants>["variant"];
export type ButtonSize = VariantProps<typeof buttonVariants>["size"];

export { Root, Root as Button };
