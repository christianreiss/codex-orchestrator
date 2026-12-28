<script lang="ts">
  import MutationNotice from "#lib/components/feedback/MutationNotice.svelte";
  import BrandMark from "#lib/components/brand/BrandMark.svelte";
  /** The frame for every signed-out or first-run screen: login, reset, CLI approval, setup. */
  import type { Snippet } from "svelte";
  import { cn } from "#lib/utils/cn.ts";
  import { PRODUCT_NAME } from "#lib/product.ts";

  type Props = {
    title: string;
    description?: string;
    width?: "sm" | "lg";
    /** For content that changes its height: the card keeps its top instead of centring anew. */
    steady?: boolean;
    children?: Snippet;
    footer?: Snippet;
  };
  let { title, description, width = "sm", steady = false, children, footer }: Props = $props();
</script>

<svelte:head><title>{title} · {PRODUCT_NAME}</title></svelte:head>

<main class="auth-scroll flex h-dvh flex-col overflow-y-auto bg-canvas px-[min(1rem,5vw)] py-8 md:px-6">
  <div class={cn("mx-auto w-full shrink-0 animate-arrive space-y-5", steady ? "mb-auto mt-[max(0px,calc(50dvh-15rem))]" : "my-auto", width === "sm" ? "max-w-[25rem]" : "max-w-4xl")}>
    <div class="flex items-center justify-center gap-2.5 text-body font-semibold tracking-tight">
      <BrandMark class="h-8 w-8" /> {PRODUCT_NAME}
    </div>
    <section aria-labelledby="auth-heading" class="space-y-5 rounded-2xl bg-background p-[min(1.25rem,5vw)] shadow-panel sm:p-8"> <!-- slop-ok: the page's one raised panel (VIS-1), not a card kit -->
      <header class="space-y-1">
        <h1 id="auth-heading" class="break-words text-h1">{title}</h1>
        {#if description}<p class="text-body text-muted-foreground">{description}</p>{/if}
      </header>
      <MutationNotice />
      <div class="min-w-0">{@render children?.()}</div>
    </section>
    {#if footer}<footer class="space-y-2 text-center text-body-sm text-muted-foreground">{@render footer()}</footer>{/if}
  </div>
</main>
