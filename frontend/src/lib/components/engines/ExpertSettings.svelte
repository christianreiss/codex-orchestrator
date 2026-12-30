<script lang="ts">
  /**
   * The last part of an engine's page, for people who know its configuration file: folded to one quiet
   * line that says what is set in there. A link to one of its rows unfolds it. The rows stay in the page
   * while it is folded, so a draft survives.
   */
  import { untrack, type Snippet } from "svelte";
  import { page } from "$app/state";
  import { MoreOptions, SettingsGroup } from "#lib/components/page/index.ts";
  import type { Engine } from "#lib/constants/engines.ts";
  import { isExpertAnchor, tabEngineForHash } from "./engine-anchors.ts";

  let { engine, summary, open = $bindable(false), children }: { engine: Engine; summary?: string; open?: boolean; children: Snippet } = $props();

  $effect(() => {
    const hash = page.url.hash;
    untrack(() => { if (isExpertAnchor(hash) && tabEngineForHash(hash) === engine) open = true; });
  });
</script>

<div id="{engine}-expert" class="scroll-mt-20">
  <MoreOptions label="Expert" {summary} bind:open keep>
    <SettingsGroup title="Expert" hideTitle>{@render children()}</SettingsGroup>
  </MoreOptions>
</div>
