<script lang="ts">
  import type { Snippet } from "svelte";
  import { formatDateTime, formatTime } from "#lib/utils/format.ts";
  import { cn } from "#lib/utils/cn.ts";
  /**
   * One message. In a `chat` the operator's own messages are a tinted bubble at the right and everybody else
   * reads at the left behind an avatar (`lead`). Messages that follow each other are one group (`first` and
   * `last` mark its ends) and stand close together. `actions` is the line that always shows; `tools` (Reply,
   * More) show under the pointer, with the focus and after a tap. The surroundings name the container `chat`.
   * Elsewhere it is a plain block with its name and time on top.
   */
  type Props = {
    id: string;
    name: string;
    createdAt: string;
    /** Replaces "Message from <name>" as the accessible name. */
    label?: string;
    operator?: boolean;
    important?: boolean;
    /** The operator's background without the word "Operator" (Chatty's own "You"). */
    muted?: boolean;
    chat?: boolean;
    /** Whose bubble it is: in a room another operator's messages read on the left. */
    mine?: boolean;
    first?: boolean;
    last?: boolean;
    /** The group starts with its author's name (a room); a direct chat has the name in its header. */
    named?: boolean;
    class?: string;
    lead?: Snippet;
    meta?: Snippet;
    children: Snippet;
    /** A quiet sign beside the time (how far an older message got). */
    sign?: Snippet;
    tools?: Snippet;
    actions?: Snippet;
  };
  let { id, name, createdAt, label, operator = false, important = false, muted = false, chat = false, mine = operator, first = true, last = true, named = false, class: className, lead, meta, children, sign, tools, actions }: Props = $props();
  const title = $derived(label ?? `${important ? "Important message" : "Message"} from ${name}`);

  /** A tap brings out the tools, as hovering does. */
  function tap(event: PointerEvent & { currentTarget: HTMLElement }) {
    if (event.pointerType === "mouse" || (event.target as Element).closest("a, button, input, summary, audio, video")) return;
    event.currentTarget.focus({ preventScroll: true });
  }
</script>

{#snippet time(quiet: string)}<time datetime={createdAt} title={formatDateTime(createdAt)} aria-label={formatDateTime(createdAt)} class={cn("shrink-0 text-caption font-normal tabular-nums text-muted-foreground", quiet)}>{formatTime(createdAt, { zone: false })}</time>{/snippet}

{#if chat}
  {@const bubble = mine && !important}
  <article {id} tabindex="-1" aria-label={title} onpointerup={tap}
    class={cn("message relative mx-auto w-full min-w-0 max-w-[75ch] rounded-lg text-body-lg outline-hidden focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-8 focus-visible:ring-offset-background", first ? "mt-6" : "mt-1", important && "rounded-xl bg-warning-muted p-4", className)}>
    {#if bubble}
      <div class="ml-auto flex w-fit max-w-[88%] flex-col items-end @xl/chat:max-w-[80%]">
        <div class="relative min-w-0 max-w-full">
          <div class={cn("min-w-0 rounded-2xl bg-accent px-4 py-2", last && "rounded-br-md")}>{@render children()}</div>
          <span class={last ? "message-time absolute bottom-2.5 right-full mr-3 flex items-center gap-1.5 whitespace-nowrap @max-xl/chat:sr-only" : "sr-only"}>{@render sign?.()}{@render time("")}</span>
          {#if tools}<div class="message-tools message-tools-mine">{@render tools()}</div>{/if}
        </div>
        {@render line("justify-end")}
      </div>
    {:else}
      <div class="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 @xl/chat:grid-cols-[2rem_minmax(0,1fr)_4.5rem]">
        {#if lead && first}<div class={cn("self-start", named ? "@xl/chat:row-span-2" : "@max-xl/chat:hidden")}>{@render lead()}</div>{/if}
        {#if named && first}
          <header class="col-start-2 flex min-w-0 flex-wrap items-baseline gap-x-2 self-center text-body">
            <span class="min-w-0 break-words font-semibold">{name}</span>
            {#if operator}<span class="text-caption font-normal text-muted-foreground">Operator</span>{/if}
            {@render meta?.()}
            {@render time("")}
          </header>
        {/if}
        <div class="col-span-2 min-w-0 @xl/chat:col-span-1 @xl/chat:col-start-2">{@render children()}{@render line("")}</div>
      </div>
      {#if !(named && first)}{@render time(first ? cn("message-time absolute @max-xl/chat:sr-only", important ? "right-4 top-4" : "right-0 top-1") : "sr-only")}{/if}
      {#if tools}<div class={cn("message-tools", important && "message-tools-inset")}>{@render tools()}</div>{/if}
    {/if}
  </article>
{:else}
  <article {id} tabindex="-1" aria-label={title}
    class={cn("mx-auto my-6 w-full min-w-0 max-w-[75ch] rounded-lg text-body-sm outline-hidden focus-visible:ring-2 focus-visible:ring-ring", important ? "bg-warning-muted p-3" : operator || muted ? "bg-muted p-3" : "", className)}>
    <header class="mb-1 flex min-w-0 items-center gap-2">
      {@render lead?.()}
      <span class="min-w-0 flex-1 break-words font-semibold">{name}{#if operator}<span class="ml-2 text-caption font-normal text-muted-foreground">Operator</span>{/if}{@render meta?.()}</span>
      <time datetime={createdAt} title={formatDateTime(createdAt)} aria-label={formatDateTime(createdAt)} class="shrink-0 text-caption font-normal tabular-nums text-muted-foreground">{formatTime(createdAt)}</time>
    </header>
    {@render children()}
    {#if actions}<footer class="mt-3 flex flex-wrap items-center gap-3 text-caption text-muted-foreground">{@render actions()}</footer>{/if}
  </article>
{/if}

{#snippet line(place: string)}{#if actions}<footer class={cn("mt-1 flex max-w-full flex-wrap items-center gap-x-3 gap-y-1 text-body-sm text-muted-foreground empty:hidden", place)}>{@render actions()}</footer>{/if}{/snippet}

<style>
  /* Reply and More: a small floating bar at the end of the message, so nothing moves when it comes out. */
  .message-tools {
    position: absolute; z-index: 10; top: calc(100% - 0.75rem); right: 0; display: flex; padding: 0.125rem;
    border-radius: 999px; background: hsl(var(--popover)); box-shadow: var(--shadow-pop);
    opacity: 0; pointer-events: none; transition: opacity var(--dur) var(--ease);
  }
  .message:focus-within .message-tools, .message-tools:has(:global([data-state="open"])) { opacity: 1; pointer-events: auto; }
  .message-time { transition: opacity var(--dur) var(--ease); }
  @media (hover: hover) and (pointer: fine) {
    .message:hover .message-tools { opacity: 1; pointer-events: auto; }
    /* With room for it, the bar takes the place of the time beside the message. */
    @container chat (min-width: 36rem) {
      .message-tools { top: -0.1875rem; padding: 0; background: transparent; box-shadow: none; pointer-events: auto; }
      .message-tools-inset { top: 0.5rem; right: 0.5rem; }
      .message-tools-mine { top: auto; bottom: 0.25rem; right: 100%; margin-right: 0.375rem; }
      .message:is(:hover, :focus-within):has(.message-tools) .message-time, .message:has(.message-tools :global([data-state="open"])) .message-time { opacity: 0; }
    }
  }
</style>
