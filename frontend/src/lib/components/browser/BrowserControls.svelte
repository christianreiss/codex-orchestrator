<script lang="ts">
  /** Take the browser over, or give it back. */
  import type { BrowserTask } from "#lib/api/browser.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import type { BrowserDesk } from "./browser-desk.svelte.ts";

  let { desk, selected, id }: { desk: BrowserDesk; selected: BrowserTask | undefined; id: string } = $props();
</script>

{#if desk.control}<Button {id} disabled={desk.give.isPending} onclick={desk.giveBack}>{desk.give.isPending ? "Giving back…" : "Give back"}</Button>
{:else}<Button {id} disabled={desk.take.isPending} onclick={() => desk.takeOver(selected)}>{desk.take.isPending ? "Taking over…" : "Take over"}</Button>{/if}
