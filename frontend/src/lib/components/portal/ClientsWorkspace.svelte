<script lang="ts">
  // Thin wrapper for the conversation embedded in the topology graph
  // (`GraphView`). The workspace itself lives in `$lib/components/agents/`;
  // this file goes away when the graph renders `DirectConversation` directly.
  import AgentsWorkspace from "$lib/components/agents/AgentsWorkspace.svelte";

  type Props = {
    embedded?: boolean;
    sessionId?: string | null;
    spawnHost?: number;
    spawnOpen?: boolean;
  };
  let { embedded = false, sessionId = null, spawnHost, spawnOpen = $bindable(false) }: Props = $props();
</script>

<AgentsWorkspace {embedded} {sessionId} {spawnHost} bind:spawnOpen />
