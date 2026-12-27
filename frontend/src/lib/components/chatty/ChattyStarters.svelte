<script lang="ts">
  /**
   * Chatty's empty conversation: how things stand, what needs the operator (the Overview's own signals and
   * sentences, read with their permissions), and questions for the page they are on. Every row sends an ordinary
   * question. The page's questions are the console's own list, so they show while the signals load or fail.
   */
  import { createQuery } from "@tanstack/svelte-query";
  import { chattyKeys, fetchChattyStarters, type ChattyStarters } from "#lib/api/chatty.ts";
  import { StatusDot } from "#lib/components/page/index.ts";
  import ChattyMascot, { type MascotPose } from "./ChattyMascot.svelte";
  import { pageQuestions } from "./starters";
  import ArrowUp from "@lucide/svelte/icons/arrow-up";

  type Props = {
    context: { page: string; kind?: string };
    canSend: boolean;
    /** Chatty can't reach an AI: the starters stay visible but say why they wait. */
    offline: boolean;
    /** Why no AI answers (server reason text). */
    offlineReason?: string | null;
    /** Chatty settings, for an operator who may change them. */
    settingsHref?: string | null;
    onSettings?: (event: MouseEvent) => void;
    onSend: (text: string) => void;
    onCommand: (text: string) => void;
    onHelp: () => void;
    /** The panel's one pose, so the empty state and the header never disagree. */
    pose: MascotPose;
  };
  let { context, canSend, offline, offlineReason = null, settingsHref = null, onSettings, onSend, onCommand, onHelp, pose }: Props = $props();

  const starters = createQuery(() => ({
    queryKey: chattyKeys.starters,
    queryFn: () => fetchChattyStarters({ page: "dashboard" }),
    staleTime: 30_000,
    retry: false,
  }));
  const data = $derived<ChattyStarters | undefined>(starters.data);
  const rows = $derived(Array.isArray(data?.needs_you) ? data.needs_you : []);
  const questions = $derived(pageQuestions(context.page, context.kind));
  const failed = $derived(Array.isArray(data?.failed) ? data.failed : []);
  /** "feedback and access requests", as the Overview's own note says it. */
  const failedText = $derived(new Intl.ListFormat("en", { type: "conjunction" }).format(failed));
  /** Clear only when every signal answered with zero; a source that failed is never "clear". */
  const calm = $derived(!!data?.calm && !failed.length);
  const headline = $derived(
    offline ? "I can't reach an AI right now."
    : rows.length ? (rows.length === 1 ? "One thing needs you." : `${rows.length} things need you.`)
    : calm ? "Your Needs-you list is clear."
    : starters.isPending ? "Checking what needs you…"
    : starters.isError ? "I couldn't check what needs you."
    : failed.length ? "I couldn't check everything."
    : "What do you want to know?",
  );
  const lead = $derived(
    offline ? `${offlineReason ? `${offlineReason[0]!.toUpperCase()}${offlineReason.slice(1)}. ` : ""}Your questions can wait here.`
    : rows.length ? "Pick one and I'll walk you through it."
    : "Ask anything. You see every change before I make it.",
  );
  const uid = $props.id();
  const leadId = `${uid}-lead`;
  const DOT = { danger: "failed", warning: "attention", info: "waiting" } as const;
</script>

<div class="chatty-empty mx-auto flex min-h-full w-full max-w-md flex-col justify-center py-6 text-body">
  <div class="flex flex-col items-center text-center">
    <ChattyMascot size={56} {pose} />
    <p class="mt-3 text-h2" role="status">{headline}</p>
    <p id={leadId} class="mt-1 text-muted-foreground">{lead}{#if offline && settingsHref}{" "}<a class="link" href={settingsHref} onclick={(e) => onSettings?.(e)}>Chatty settings</a>{/if}</p>
    {#if starters.isError}
      <p class="mt-1 text-body-sm text-muted-foreground">{#if offline}I couldn't check what needs you.{" "}{/if}<button type="button" class="link" onclick={() => void starters.refetch()}>Check again</button></p>
    {:else if failed.length}
      <p class="mt-1 text-body-sm text-muted-foreground">Not read: {failedText}{rows.length ? ", so this may not be everything" : ""}.</p>
    {/if}
  </div>

  {#if rows.length}
    <ul class="mt-6 divide-y border-y" aria-label="Needs you">
      {#each rows as row (row.id)}<li>{@render ask(row.label, row.prompt, row.detail, DOT[row.tone])}</li>{/each}
    </ul>
  {/if}
  {#if questions.length}
    <div class="mt-6 divide-y border-y" role="group" aria-label="Questions to start with">
      {#each questions as question (question)}{@render ask(question, question)}{/each}
    </div>
  {/if}
  <div class="mt-5 flex flex-wrap justify-center gap-2" role="group" aria-label="Shortcuts">
    {@render command("/status", () => onCommand("/status"))}{@render command("@", () => onCommand("@"), "point at something")}{@render command("/help", onHelp)}
  </div>
</div>

{#snippet ask(label: string, prompt: string, detail?: string | null, dot?: (typeof DOT)[keyof typeof DOT])}
  <button type="button" class="starter-row group/ask flex min-h-11 w-full items-center gap-3 px-2 py-2.5 text-left outline-hidden transition-colors duration-operator hover:bg-muted focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-not-allowed disabled:text-muted-foreground disabled:hover:bg-transparent" disabled={!canSend} aria-describedby={canSend ? undefined : leadId} onclick={() => onSend(prompt)}>
    <span class="flex min-w-0 flex-1 gap-3">
      {#if dot}<span class="flex h-[1lh] shrink-0 items-center"><StatusDot state={dot} /></span>{/if}
      <span class="min-w-0 flex-1">{#if dot}<span class="sr-only">Ask about: </span>{/if}<span class={dot ? "block break-words font-medium" : "break-words"}>{label}</span>{#if detail}<span class="block break-words text-body-sm text-muted-foreground">{detail}</span>{/if}</span>
    </span>
    <ArrowUp class="h-4 w-4 shrink-0 text-muted-foreground/70 transition-colors duration-operator group-hover/ask:text-primary group-focus-visible/ask:text-primary group-disabled/ask:invisible" aria-hidden="true" />
  </button>
{/snippet}

{#snippet command(text: string, onclick: () => void, words?: string)}<button type="button" class="chatty-command inline-flex min-h-8 items-center gap-2 rounded-full bg-muted px-3 font-mono text-body-sm text-foreground outline-hidden transition-colors hover:bg-secondary focus-visible:ring-2 focus-visible:ring-ring" {onclick}>{text}{#if words}{" "}<span class="font-sans text-muted-foreground">{words}</span>{/if}</button>{/snippet}
