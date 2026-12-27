<script lang="ts">
  import type { HTMLAnchorAttributes, HTMLButtonAttributes } from "svelte/elements";
  import type { Snippet } from "svelte";
  import { cn } from "#lib/utils/cn.ts";
  import { buttonVariants, type ButtonSize, type ButtonVariant } from "./index";

  type BaseProps = {
    variant?: ButtonVariant;
    size?: ButtonSize;
    class?: string;
    children?: Snippet;
  };

  type Props = BaseProps &
    (
      | ({ href: string } & Omit<HTMLAnchorAttributes, "href" | "class" | "children">)
      | ({ href?: undefined } & Omit<HTMLButtonAttributes, "class" | "children">)
    );

  let {
    variant = "default",
    size = "default",
    class: className,
    children,
    href,
    ...rest
  }: Props = $props();

  // Split rest into typed branches.
  const anchorRest = $derived(rest as Omit<HTMLAnchorAttributes, "href" | "class" | "children">);
  const buttonRest = $derived(rest as Omit<HTMLButtonAttributes, "class" | "children">);

  /**
   * A button switched off while it has the focus (it saves, or nothing is left to save) would drop the focus to
   * the page. This one lets go of it only when the operator does: until then it is `aria-disabled`, and a press
   * does nothing.
   */
  let held = $state(false);
  const off = $derived(Boolean(buttonRest.disabled));
  function holdFocus(node: HTMLButtonElement) {
    // Leaving the window blurs it too, but it is still the page's active control. The answer waits a moment: a
    // button that goes away with the focus is blurred in the middle of the update that removes it.
    const follow = () => queueMicrotask(() => { held = document.activeElement === node; });
    const press = (event: MouseEvent) => { if (off) { event.preventDefault(); event.stopImmediatePropagation(); } };
    node.addEventListener("focus", follow);
    node.addEventListener("blur", follow);
    node.addEventListener("click", press, true);
    return () => {
      node.removeEventListener("focus", follow);
      node.removeEventListener("blur", follow);
      node.removeEventListener("click", press, true);
    };
  }
</script>

{#if href}
  <a {href} class={cn(buttonVariants({ variant, size }), className)} {...anchorRest}>
    {@render children?.()}
  </a>
{:else}
  <button
    type={(buttonRest.type as "button" | "submit" | "reset" | undefined) ?? "button"}
    class={cn(buttonVariants({ variant, size }), off && "pointer-events-none opacity-50", className)}
    {...buttonRest}
    disabled={off && !held}
    aria-disabled={off && held ? true : buttonRest["aria-disabled"]}
    {@attach holdFocus}
  >
    {@render children?.()}
  </button>
{/if}
