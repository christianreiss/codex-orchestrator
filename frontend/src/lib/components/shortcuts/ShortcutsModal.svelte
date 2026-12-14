<script lang="ts">
  import { onMount, onDestroy } from "svelte";
  import { browser } from "$app/env";
  import * as Dialog from "#lib/components/ui/dialog/index.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import type { Capability } from "#lib/auth/capabilities.ts";

  interface ShortcutEntry {
    keys: string[];
    description: string;
    /** Listed only for roles that hold it: the key does nothing otherwise. */
    capability?: Capability;
  }

  interface ShortcutGroup {
    title: string;
    entries: ShortcutEntry[];
  }

  // Best-effort platform detection for the Cmd / Ctrl glyph.
  const isMac =
    browser && typeof navigator !== "undefined" && /Mac|iPod|iPhone|iPad/.test(navigator.platform);
  const modKey = isMac ? "⌘" : "Ctrl";

  const ALL_GROUPS: ShortcutGroup[] = [
    {
      title: "Navigation",
      entries: [
        { keys: [modKey, "K"], description: "Open command palette" },
        { keys: ["/"], description: "Open command palette without a modifier key" },
        { keys: ["Esc"], description: "Close the active overlay" },
      ],
    },
    {
      title: "Actions",
      entries: [
        { keys: ["N"], description: "Register a new host", capability: "hosts.security_transition" },
        { keys: ["C"], description: "Open or close Chatty", capability: "chatty.use" },
      ],
    },
    {
      title: "Help",
      entries: [
        { keys: ["?"], description: "Show this shortcut guide" },
      ],
    },
  ];

  const GROUPS = $derived(
    ALL_GROUPS.map((group) => ({ ...group, entries: group.entries.filter((entry) => !entry.capability || $authStore.can(entry.capability)) })).filter((group) => group.entries.length > 0),
  );

  let open = $state(false);

  function handleOpen(): void {
    open = true;
  }

  let listener: ((e: Event) => void) | null = null;

  onMount(() => {
    if (!browser) return;
    listener = () => handleOpen();
    window.addEventListener("codex:open-shortcuts", listener);
  });

  onDestroy(() => {
    if (browser && listener) {
      window.removeEventListener("codex:open-shortcuts", listener);
    }
  });
</script>

<Dialog.Root bind:open>
  <Dialog.Content size="sm">
    <Dialog.Header>
      <Dialog.Title>Keyboard shortcuts</Dialog.Title>
      <Dialog.Description>
        Move around the fleet without leaving the keyboard.
      </Dialog.Description>
    </Dialog.Header>

    <div class="mt-2 space-y-4">
      {#each GROUPS as group (group.title)}
        <div>
          <p class="section-label mb-1.5">
            {group.title}
          </p>
          <div class="grid grid-cols-1 gap-1.5">
            {#each group.entries as entry (entry.description)}
              <div
                class="flex items-center justify-between gap-4 rounded-md border border-border bg-muted/40 px-3 py-2"
              >
                <span class="text-body text-foreground">{entry.description}</span>
                <span class="flex items-center gap-1">
                  {#each entry.keys as key, i (i)}
                    {#if i > 0}
                      <span class="text-body-sm text-muted-foreground">+</span>
                    {/if}
                    <kbd
                      class="inline-flex min-w-[1.75rem] items-center justify-center rounded-md border border-border bg-background px-1.5 py-0.5 text-body-sm font-mono font-medium text-foreground"
                    >
                      {key}
                    </kbd>
                  {/each}
                </span>
              </div>
            {/each}
          </div>
        </div>
      {/each}
    </div>
    <p class="border-t pt-3 text-body-sm leading-relaxed text-muted-foreground">Single-key shortcuts are paused while you type in a form or editor.</p>
  </Dialog.Content>
</Dialog.Root>
