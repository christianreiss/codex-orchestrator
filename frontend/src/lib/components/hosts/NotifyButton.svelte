<script lang="ts">
  /** Offers a desktop notification for access requests, as long as the browser was never asked. */
  import { browser } from "$app/env";
  import { toast } from "svelte-sonner";
  import { Button } from "#lib/components/ui/button/index.ts";

  let { class: className }: { class?: string } = $props();

  let permission = $state<NotificationPermission | "unsupported">(browser && typeof Notification !== "undefined" ? Notification.permission : "unsupported");
  async function ask(): Promise<void> {
    try {
      permission = await Notification.requestPermission();
      if (permission === "granted") toast.success("You will be notified while this tab is in the background");
    } catch { /* The browser said no. */ }
  }
</script>

{#if permission === "default"}<Button variant="ghost" size="sm" class={className} onclick={() => void ask()}>Notify me in the background</Button>{/if}
