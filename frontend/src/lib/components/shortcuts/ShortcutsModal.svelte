<script lang="ts">
  /** The keys that work everywhere in the console, for the signed-in role. Opened by `?`, the account menu and the search. */
  import { onMount } from "svelte";
  import * as Dialog from "#lib/components/ui/dialog/index.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import type { Capability } from "#lib/auth/capabilities.ts";

  const mod = /Mac|iPod|iPhone|iPad/.test(navigator.platform) ? "⌘" : "Ctrl";
  /** `keys` holds the ways to do it, each a list of keys pressed together. A key a role cannot use is not listed. */
  const SHORTCUTS: { does: string; keys: string[][]; capability?: Capability }[] = [
    { does: "Search", keys: [[mod, "K"], ["/"]] },
    { does: "Switch between console and chat", keys: [[mod, "J"]], capability: "chat.use" },
    { does: "Ask Chatty", keys: [["C"]], capability: "chatty.use" },
    { does: "Add host", keys: [["N"]], capability: "hosts.security_transition" },
    { does: "Close what is open", keys: [["Esc"]] },
    { does: "Show this list", keys: [["?"]] },
  ];
  const listed = $derived(SHORTCUTS.filter((entry) => !entry.capability || $authStore.can(entry.capability)));

  let open = $state(false);
  onMount(() => {
    const show = () => { open = true; };
    window.addEventListener("codex:open-shortcuts", show);
    return () => window.removeEventListener("codex:open-shortcuts", show);
  });
</script>

<Dialog.Root bind:open>
  <Dialog.Content size="sm">
    <Dialog.Header><Dialog.Title>Keyboard shortcuts</Dialog.Title></Dialog.Header>
    <dl class="divide-y border-b text-body">
      {#each listed as entry (entry.does)}
        <div class="flex min-h-11 items-center justify-between gap-4 py-2">
          <dt>{entry.does}</dt>
          <dd class="flex items-center gap-1.5 text-body-sm text-muted-foreground">
            {#each entry.keys as keys, i (i)}{#if i}<span>or</span>{/if}{#each keys as key (key)}<kbd class="keyboard-key min-h-6 min-w-6 text-body-sm">{key}</kbd>{/each}{/each}
          </dd>
        </div>
      {/each}
    </dl>
    <p class="text-body-sm text-muted-foreground">Single keys rest while you type.</p>
  </Dialog.Content>
</Dialog.Root>
