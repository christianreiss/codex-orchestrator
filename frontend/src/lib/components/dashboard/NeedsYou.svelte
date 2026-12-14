<script lang="ts">
  /**
   * The Overview's "Needs you" list (see needs-you.ts for what is counted). The page owns the reads
   * (`createNeedsYou`), so its verdict sentence and this list say the same counts.
   */
  import { resolve } from "$app/paths";
  import ChevronRight from "@lucide/svelte/icons/chevron-right";
  import CircleCheck from "@lucide/svelte/icons/circle-check";
  import Info from "@lucide/svelte/icons/info";
  import TriangleAlert from "@lucide/svelte/icons/triangle-alert";
  import { Section, Timestamp } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { cn } from "#lib/utils/cn.ts";
  import type { NeedsYouReads } from "./needs-you-state.svelte";

  let { needs }: { needs: NeedsYouReads } = $props();
  const list = $derived(needs.list);

  const failedText = $derived(new Intl.ListFormat("en", { type: "conjunction" }).format(list.failed.map((entry) => entry.label)));
  const deniedText = $derived(new Intl.ListFormat("en", { type: "conjunction" }).format(list.denied.map((entry) => entry.label)));
  const retry = () => needs.retry();
</script>

<Section title="Needs you">
  {#if list.rows.length}
    <ul class="divide-y rounded-md border" aria-label="Waiting on you">
      {#each list.rows as row (row.id)}
        <li>
          <a
            href={resolve(row.href.slice(1))}
            class="flex items-center gap-3 px-3 py-2.5 text-body outline-hidden transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            data-tone={row.tone}
          >
            {#if row.tone === "info"}
              <Info class="h-4 w-4 shrink-0 text-info" aria-hidden="true" />
            {:else}
              <TriangleAlert class={cn("h-4 w-4 shrink-0", row.tone === "danger" ? "text-destructive" : "text-warning")} aria-hidden="true" />
            {/if}
            <span class="min-w-0 flex-1">
              <span class="block">{row.text}{#if row.until}, {#if row.untilLead}{row.untilLead}{" "}{/if}<Timestamp value={row.until} compact live />{/if}</span>
              {#if row.detail}<span class="block text-body-sm text-muted-foreground">{row.detail}</span>{/if}
            </span>
            <ChevronRight class="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          </a>
        </li>
      {/each}
    </ul>
  {/if}
  {#if list.denied.length}
    <p class={cn("text-body-sm text-muted-foreground", list.rows.length && "mt-2")} data-testid="needs-you-denied">
      No access to {deniedText}, so anything waiting there is not listed here.
    </p>
  {/if}
  {#if list.failed.length}
    <p class={cn("flex flex-wrap items-center gap-2 text-body-sm text-warning", list.rows.length && "mt-2")} role="alert">
      Could not check {failedText}, so something waiting there may not be listed.
      <Button size="sm" variant="outline" onclick={retry}>Retry</Button>
    </p>
  {:else if list.calm}
    <p class="flex items-center gap-2 text-body text-muted-foreground"><CircleCheck class="h-4 w-4 text-success" aria-hidden="true" /> Nothing needs you right now.</p>
  {:else if list.pending && !list.rows.length}
    <p class="text-body-sm text-muted-foreground">Checking what needs you…</p>
  {/if}
</Section>
