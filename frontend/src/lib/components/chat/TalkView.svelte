<script lang="ts">
  /**
   * A conversation by voice, over the message pane: one shape that shows what happens, what was understood and
   * what is being said, and three controls. The messages arrive in the conversation beneath as always.
   */
  import AudioLines from "@lucide/svelte/icons/audio-lines";
  import Ear from "@lucide/svelte/icons/ear";
  import LoaderCircle from "@lucide/svelte/icons/loader-circle";
  import Mic from "@lucide/svelte/icons/mic";
  import MicOff from "@lucide/svelte/icons/mic-off";
  import PanelRight from "@lucide/svelte/icons/panel-right";
  import RadioTower from "@lucide/svelte/icons/radio-tower";
  import { onDestroy, untrack } from "svelte";
  import { SvelteSet } from "svelte/reactivity";
  import { IconAction } from "#lib/components/page/index.ts";
  import type { Action, DocumentRef } from "#lib/api/chat.ts";
  import { latestAction } from "#lib/chat/actions.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import ActionCard from "./ActionCard.svelte";
  import { chatUi, decisions } from "./state.svelte.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { interruptVoice, muteVoice, retryVoice, voice } from "./voice.svelte.ts";

  type Props = { conversation: string | null; actions: Action[]; documents: DocumentRef[]; onend: () => void };
  let { conversation, actions, documents, onend }: Props = $props();

  // --- what needs a click or can be opened ----------------------------------
  /** How long a decided card stays to say what became of it. */
  const STAYS = 8000;
  const over = (action: Action) => !["pending", "running"].includes(latestAction(action, decisions[action.id]).state);
  // What was there and decided before the talk, and documents already written, are the conversation's business.
  const gone = new SvelteSet<string>(untrack(() => actions.filter(over).map((a) => a.id)));
  const before = new Set(untrack(() => documents.map((d) => `${d.id}:${d.version}`)));
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  $effect(() => {
    for (const action of actions) if (over(action) && !gone.has(action.id) && !timers.has(action.id)) timers.set(action.id, setTimeout(() => gone.add(action.id), STAYS));
  });
  onDestroy(() => timers.forEach(clearTimeout));
  const cards = $derived(actions.filter((a) => !gone.has(a.id)));
  /** The newest version of each document the talk wrote or changed. */
  const made = $derived([...new Map(documents.filter((d) => !before.has(`${d.id}:${d.version}`)).map((d) => [d.id, d])).values()]);
  const run = $derived(voice.run);
  const state = $derived(!run ? "Listening" : run.broken ? "Stopped" : run.muted && run.phase !== "speaking" ? "Muted" : { connecting: "Starting…", listening: "Listening", thinking: "Thinking", speaking: "Speaking" }[run.phase]);
</script>

<!-- On the window: a button that goes away takes the focus with it, Escape must still end the talk. -->
<svelte:window onkeydown={(event) => { if (event.key === "Escape" && !event.defaultPrevented && !chatUi.handover && !chatUi.preview && !chatUi.voiceSetup) onend(); }} />

<section class="absolute inset-0 z-20 flex min-h-0 flex-col items-center bg-background px-4 pb-[max(1rem,env(safe-area-inset-bottom))] pt-[env(safe-area-inset-top)] outline-hidden" aria-label="Talk"
  tabindex="-1" {@attach (node: HTMLElement) => node.focus()}>
  <div class="flex min-h-0 w-full max-w-[60ch] flex-1 flex-col items-center gap-6 overflow-y-auto py-4 text-center [justify-content:safe_center]">
    <div class="relative grid h-36 w-36 shrink-0 place-items-center" data-phase={state} aria-hidden="true">
      <span class={["absolute inset-0 rounded-full", state === "Muted" || state === "Stopped" ? "bg-muted" : "bg-accent", state === "Listening" && "talk-breathe", state === "Speaking" && "talk-speak"]}></span>
      {#if state === "Thinking" || state === "Starting…"}<span class="absolute inset-2 animate-spin rounded-full border-2 border-transparent border-t-primary motion-reduce:animate-none"></span>{/if}
      <span class={["relative", state === "Muted" || state === "Stopped" ? "text-muted-foreground" : "text-primary"]}>
        {#if state === "Muted" || state === "Stopped"}<MicOff class="h-9 w-9" />{:else if state === "Speaking"}<AudioLines class="h-9 w-9" />{:else if state === "Thinking" || state === "Starting…"}<LoaderCircle class="h-9 w-9 opacity-0" />{:else}<Ear class="h-9 w-9" />{/if}
      </span>
    </div>
    <p class="text-h2" aria-live="polite">{state}</p>
    {#if run?.broken}
      <p class="text-body text-destructive" role="alert">{run.broken}</p>
    {:else}
      {#if run?.error}<p class="text-body-sm text-destructive" role="alert">{run.error}</p>{/if}
      <div class="w-full space-y-3 [overflow-wrap:anywhere]">
        {#if run?.heard}<p class="text-body text-muted-foreground"><span class="sr-only">You:</span> {run.heard}</p>{/if}
        {#if run?.saying}<p class="text-body-lg"><span class="sr-only">Answer:</span> {run.saying}</p>{/if}
      </div>
    {/if}
    {#if conversation}
      {#each made as document (document.id)}
        <div class="flex w-full max-w-md shrink-0 items-center gap-1 rounded-xl border pr-1 text-left">
          <button type="button" class="flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-xl px-3 py-1.5 text-left outline-hidden hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring" onclick={(event) => { chatUi.opener = event.currentTarget; chatUi.document = { conversation, id: document.id, version: null }; }}>
            <PanelRight class="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" /><span class="min-w-0 truncate text-body font-semibold">{document.title}</span>
          </button>
          {#if $authStore.can("agent_messaging.manage")}
            <IconAction label="Give to an agent" onclick={() => (chatUi.handover = { conversation, id: document.id, version: document.version, title: document.title })}><RadioTower aria-hidden="true" /></IconAction>
          {/if}
        </div>
      {/each}
    {/if}
    {#each cards as action (action.id)}<ActionCard {action} compact />{/each}
  </div>
  <div class="flex shrink-0 flex-wrap items-center justify-center gap-3">
    {#if run?.broken}
      <Button variant="outline" class="min-h-11" onclick={retryVoice}>Try again</Button>
    {:else}
      <Button variant="outline" class="min-h-11" aria-pressed={run?.muted ?? false} onclick={() => muteVoice(!run?.muted)}>
        {#if run?.muted}<MicOff class="h-4 w-4" aria-hidden="true" />{:else}<Mic class="h-4 w-4" aria-hidden="true" />{/if}Mute
      </Button>
      {#if run?.phase === "speaking"}<Button variant="outline" class="min-h-11" onclick={interruptVoice}>Interrupt</Button>{/if}
    {/if}
    <Button class="min-h-11" onclick={onend}>End</Button>
  </div>
</section>

<style>
  .talk-breathe { animation: talk-breathe 3.2s ease-in-out infinite; }
  .talk-speak { animation: talk-breathe 1.1s ease-in-out infinite; }
  @keyframes talk-breathe { 0%, 100% { transform: scale(0.86); } 50% { transform: scale(1); } }
  @media (prefers-reduced-motion: reduce) { .talk-breathe, .talk-speak { animation: none; } }
</style>
