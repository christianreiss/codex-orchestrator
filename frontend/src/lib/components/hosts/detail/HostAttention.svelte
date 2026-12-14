<script lang="ts">
  /** "What to do": what is wrong with this host, each with an inline Fix. The first block under the status strip (Direction C). */
  import { goto } from "$app/navigation";
  import { resolve } from "$app/paths";
  import CircleCheck from "@lucide/svelte/icons/circle-check";
  import TriangleAlert from "@lucide/svelte/icons/triangle-alert";
  import Info from "@lucide/svelte/icons/info";
  import { useQueryClient } from "@tanstack/svelte-query";
  import { Section } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { createDisableInsecureMutation } from "#lib/api/insecure.ts";
  import type { AttentionItem } from "../hostAttention";
  import { run } from "./actions";

  /** `items` come from the page, which states the same list in its verdict sentence. */
  type Props = { items: AttentionItem[]; id: string; onInstall: () => void };
  let { items, id, onInstall }: Props = $props();

  const disableAccess = createDisableInsecureMutation(useQueryClient());

  // Several problems often share one remedy; say what it does once.
  const hintShownFor = $derived.by(() => {
    const seen = new Set<string>();
    return new Set(items.filter((item) => item.hint && !seen.has(item.hint) && seen.add(item.hint)).map((item) => item.id));
  });

  function fix(item: AttentionItem): void {
    if (item.fix === "install") onInstall();
    else if (item.fix === "review-access") window.dispatchEvent(new CustomEvent("codex:open-insecure-approvals"));
    else if (item.fix === "close-window") { if (!disableAccess.isPending) void run("Temporary access closed", disableAccess.mutateAsync({ id })); }
    else if (item.fix === "engines-page") void goto(resolve("engines"));
  }
  const fixLabel: Record<NonNullable<AttentionItem["fix"]>, string> = {
    install: "Fix", "review-access": "Review", "close-window": "Close", "engines-page": "Open Engines",
  };
</script>

<Section title="What to do">
  {#if items.length === 0}
    <p class="flex items-center gap-2 text-body text-muted-foreground"><CircleCheck class="h-4 w-4 text-success" /> Nothing to do.</p>
  {:else}
    <ul class="divide-y rounded-md border" aria-label="Problems on this host">
      {#each items as item (item.id)}
        <li class="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2.5" data-tone={item.tone}>
          {#if item.tone === "warning"}<TriangleAlert class="h-4 w-4 shrink-0 text-warning" />{:else}<Info class="h-4 w-4 shrink-0 text-info" />{/if}
          <div class="min-w-0 flex-1">
            <p class="text-body">{item.text}</p>
            {#if item.hint && hintShownFor.has(item.id)}<p class="text-body-sm text-muted-foreground">{item.hint}</p>{/if}
          </div>
          {#if item.fix}
            {@const closing = item.fix === "close-window" && disableAccess.isPending}
            <Button size="sm" variant={item.tone === "warning" ? "default" : "outline"} aria-label={`${closing ? "Closing" : fixLabel[item.fix]}: ${item.text}`} title={item.hint} disabled={closing} onclick={() => fix(item)}>
              {closing ? "Closing…" : fixLabel[item.fix]}
            </Button>
          {/if}
        </li>
      {/each}
    </ul>
  {/if}
</Section>
