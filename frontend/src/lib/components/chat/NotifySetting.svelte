<script lang="ts">
  /** Notifications for this browser: the switch, a test, and what stands in the way. */
  import { onMount } from "svelte";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { Switch } from "#lib/components/ui/switch/index.ts";
  import { chatApi } from "#lib/api/chat.ts";
  import { currentlyOn, needsHomeScreen, pushSupported, turnPushOff, turnPushOn } from "#lib/chat/push.ts";

  const supported = pushSupported();
  const install = needsHomeScreen();
  let on = $state(false);
  let denied = $state(supported && Notification.permission === "denied");
  let busy = $state(false);
  let problem = $state("");
  let said = $state("");
  onMount(() => { void currentlyOn().then((value) => (on = value)).catch(() => {}); });
  const words = (cause: unknown) => (cause instanceof Error ? cause.message : "the server refused");

  async function set(next: boolean) {
    busy = true;
    problem = said = "";
    try {
      await (next ? turnPushOn() : turnPushOff());
      on = next;
    } catch (cause) {
      problem = `Not ${next ? "turned on" : "turned off"}: ${words(cause)}`;
    }
    denied = supported && Notification.permission === "denied";
    busy = false;
  }
  async function probe() {
    problem = said = "";
    try {
      const { sent } = await chatApi.testPush();
      said = sent ? "Test sent." : "No browser of yours is signed up.";
    } catch (cause) {
      problem = `Not sent: ${words(cause)}`;
    }
  }
</script>

<section class="mt-6 space-y-2" aria-labelledby="chat-notify-title">
  <h3 id="chat-notify-title" class="text-h2">Notifications</h3>
  <div class="flex items-center justify-between gap-3">
    <label class="text-body" for="chat-notify">Notify me on this device</label>
    <Switch id="chat-notify" checked={on} disabled={busy || !supported || install || (denied && !on)} onCheckedChange={(next) => void set(Boolean(next))} />
  </div>
  {#if install}
    <p class="text-body-sm text-muted-foreground">On an iPhone or iPad, first put the chat on the home screen: tap Share, then “Add to Home Screen”, and open it from there.</p>
  {:else if !supported}
    <p class="text-body-sm text-muted-foreground">This browser cannot show notifications.</p>
  {:else if denied}
    <p class="text-body-sm text-muted-foreground">Notifications are blocked for this site. Allow them in the browser’s site settings, then switch this on.</p>
  {:else}
    <p class="text-body-sm text-muted-foreground">When an answer is finished and you are not looking.</p>
  {/if}
  {#if on}<Button variant="outline" size="sm" class="pointer-coarse:min-h-11" onclick={probe}>Send a test</Button>{/if}
  <p class="text-body-sm" role="status">{said}</p>
  {#if problem}<p class="text-body-sm text-destructive" role="alert">{problem}</p>{/if}
</section>
