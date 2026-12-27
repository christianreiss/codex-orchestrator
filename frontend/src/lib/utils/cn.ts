import { clsx, type ClassValue } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";
import { createTV } from "tailwind-variants/lite";

// Custom typography names are sizes, not colors. Both cn and tv must know this
// or text-body-sm silently removes text-primary-foreground.
const merge = extendTailwindMerge({
  extend: { classGroups: { "font-size": [{ text: ["body", "body-sm", "caption", "body-lg", "title", "h1", "h2", "h3", "figure"] }] } },
});
export function cn(...inputs: ClassValue[]): string { return merge(clsx(inputs)); }

// Component recipes resolve conflicts with the same merger as cn, so the
// console ships one merge engine.
export const tv = createTV({ twMerge: merge });
