<script lang="ts">
  import { page } from "$app/state";
  import ChatView from "#lib/components/chat/ChatView.svelte";
</script>

{#key page.params.id}
  <ChatView id={page.params.id} />
{/key}
