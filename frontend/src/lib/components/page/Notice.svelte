<script lang="ts">
  /**
   * One thing to know or do, above the page's content: a title, one line, one action. `warning` is for
   * what the operator has to act on; everything else stays neutral.
   */
  import type { Component, Snippet } from "svelte";
  import { WarningIcon } from "#lib/verdict/tone-icons.ts";
  import { cn } from "#lib/utils/cn.ts";

  type Props = {
    title: string;
    description?: string;
    tone?: "neutral" | "warning";
    icon?: Component;
    action?: Snippet;
    /** More under the line: a short list of links. */
    children?: Snippet;
    id?: string;
    testId?: string;
  };
  let { title, description, tone = "neutral", icon, action, children, id, testId }: Props = $props();
  const uid = $props.id();
  const Icon = $derived(icon ?? (tone === "warning" ? WarningIcon : null));
</script>

<section {id} class={cn("flex animate-arrive flex-wrap items-center gap-x-4 gap-y-3 rounded-xl px-4 py-3", tone === "warning" ? "bg-warning-muted text-warning-muted-foreground" : "bg-muted")} aria-labelledby="{uid}-title" data-testid={testId}>
  {#if Icon}<Icon class={cn("h-5 w-5 shrink-0", tone === "neutral" && "text-muted-foreground")} aria-hidden="true" />{/if}
  <div class="min-w-0 flex-1 basis-64">
    <h2 id="{uid}-title" class="text-body font-semibold">{title}</h2>
    {#if description}<p class={cn("text-body-sm", tone === "neutral" && "text-muted-foreground")}>{description}</p>{/if}
    {@render children?.()}
  </div>
  <!-- With very large text a long button label wraps instead of pushing the page sideways. -->
  {#if action}<div class="flex max-w-full shrink-0 flex-wrap items-center gap-2 [&_button]:h-auto [&_button]:min-h-8 [&_button]:max-w-full [&_button]:whitespace-normal [&_button]:py-1">{@render action()}</div>{/if}
</section>
