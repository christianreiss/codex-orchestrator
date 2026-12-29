<script lang="ts">
  /** The chat's part of the shared sidebar (layout/Sidebar.svelte): its list, or its icons while the sidebar is folded. */
  import { shellLayout } from "#lib/components/layout/shell.svelte.ts";
  import ChatRail from "./ChatRail.svelte";
  import ConversationList from "./ConversationList.svelte";
</script>

{#if shellLayout.rail}<ChatRail />{:else}<ConversationList />{/if}
