<script lang="ts">
  /**
   * Chatty's empty conversation. The server reads the Overview's "Needs you"
   * signals with the operator's own permissions (GET /admin/chatty/starters)
   * and returns each non-zero row with the Overview's sentence and count, so
   * the two never disagree; a zero or unreadable signal is not offered. Below
   * them sit questions for the current page. Every starter sends an ordinary
   * question with the page context. The page questions are the console's own
   * list (the server's is the same, shared fixture), so they need no request,
   * show while the rows load or fail, and a navigation does not re-read the
   * Needs-you rows: those are one query for every page.
   */
  import { toStore } from "svelte/store";
  import { createQuery } from "@tanstack/svelte-query";
  import { chattyKeys, fetchChattyStarters, type ChattyStarters } from "$lib/api/chatty";
  import ChattyMascot, { type MascotPose } from "./ChattyMascot.svelte";
  import MessageSquarePlus from "@lucide/svelte/icons/message-square-plus";
  import ArrowRight from "@lucide/svelte/icons/arrow-right";
  import { TONE_ICON } from "./tones";
  import { pageQuestions } from "./starters";

  type Props = {
    context: { page: string; kind?: string };
    canSend: boolean;
    /** Chatty can't reach an AI: the starters stay visible but say why they wait. */
    offline: boolean;
    /** Why no AI answers (server reason text), shown in the offline lead instead of a second notice. */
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

  const starters = createQuery(toStore(() => ({
    queryKey: chattyKeys.starters,
    queryFn: () => fetchChattyStarters({ page: "dashboard" }),
    staleTime: 30_000,
    retry: false,
  })));
  const data = $derived<ChattyStarters | undefined>($starters.data);
  const rows = $derived(Array.isArray(data?.needs_you) ? data.needs_you : []);
  const questions = $derived(pageQuestions(context.page, context.kind));
  const failed = $derived(Array.isArray(data?.failed) ? data.failed : []);
  /** "feedback and access requests", as the Overview's own note says it. */
  const failedText = $derived(new Intl.ListFormat("en", { type: "conjunction" }).format(failed));
  /** Calm only when every Overview signal answered with zero; a failed source is never "all quiet". */
  const calm = $derived(!!data?.calm && !failed.length);
  const headline = $derived(
    offline ? "I can't reach an AI right now."
    : rows.length ? (rows.length === 1 ? "One thing needs you." : `${rows.length} things need you.`)
    : calm ? "Your Needs-you list is clear."
    : "Hi, I'm Chatty.",
  );
  const lead = $derived(
    offline ? `${offlineReason ? `${offlineReason[0]!.toUpperCase()}${offlineReason.slice(1)}. ` : ""}Your questions can wait here until it's back.`
    : rows.length ? "Pick one and I'll walk you through it. Before I change anything, I show you the change."
    : calm ? "Nothing from the Overview's checks is waiting on you. Pages can still have details worth a look, so ask me about anything here."
    : "Ask me about your fleet, or have me change something. I'll show you the change before I make it.",
  );
  const uid = $props.id();
  const leadId = `${uid}-lead`;
  const toneIcon = { danger: TONE_ICON.danger, warning: TONE_ICON.warning, info: TONE_ICON.info } as const;
</script>

<div class="chatty-empty mx-auto flex max-w-md flex-col py-6">
  <div class="flex flex-col items-center text-center">
    <ChattyMascot size={56} {pose} />
    <p class="mt-4 text-h2 font-semibold">{headline}</p>
    <p id={leadId} class="mt-1 text-body text-muted-foreground">{lead}{#if offline && settingsHref}{" "}<a class="text-primary underline-offset-4 hover:underline" href={settingsHref} onclick={(e) => onSettings?.(e)}>Chatty settings</a>{/if}</p>
    {#if failed.length && !rows.length && !offline}
      <!-- With no rows, what could not be read is the whole answer: its own sentence, above the fold at 320 px. -->
      <p class="mt-2 text-body-sm text-muted-foreground">I couldn't read {failedText}, so I can't say whether anything there needs you.</p>
    {/if}
  </div>

  {#if $starters.isPending}
    <p class="mt-6 text-center text-body-sm text-muted-foreground" role="status">Checking what needs you…</p>
  {:else if $starters.isError}
    <div class="mt-6 flex flex-wrap items-center justify-center gap-x-3 gap-y-1 text-body-sm text-muted-foreground" role="status">
      <span>I couldn't check what needs you.</span>
      <button type="button" class="chatty-element starter-retry" onclick={() => void $starters.refetch()}>Check again</button>
    </div>
  {:else if rows.length}
    <ul class="mt-6 space-y-2" aria-label="Needs you">
      {#each rows as row (row.id)}
        {@const Icon = toneIcon[row.tone]}
        <li>
          <button type="button" class="chatty-element starter-row tone-{row.tone}" disabled={!canSend} aria-describedby={canSend ? undefined : leadId} onclick={() => onSend(row.prompt)}>
            <Icon size={16} class="mt-0.5 shrink-0 tone-icon" aria-hidden="true" />
            <span class="min-w-0 flex-1">
              <span class="sr-only">Ask about: </span><span class="block break-words font-medium">{row.label}</span>
              {#if row.detail}<span class="block break-words text-caption text-muted-foreground">{row.detail}</span>{/if}
            </span>
            <span class="starter-ask" aria-hidden="true">Ask<ArrowRight size={14} /></span>
          </button>
        </li>
      {/each}
    </ul>
  {/if}
  {#if failed.length && rows.length}
    <p class="mt-3 text-center text-caption text-muted-foreground">I couldn't read {failedText}, so this may not be everything.</p>
  {/if}

  {#if questions.length}
    <div class="starter-questions mt-6 flex flex-wrap justify-center gap-2" role="group" aria-label="Questions to start with">
      {#each questions as question (question)}
        <button type="button" class="chatty-element chatty-suggestion" disabled={!canSend} aria-describedby={canSend ? undefined : leadId} onclick={() => onSend(question)}>
          <MessageSquarePlus size={16} class="shrink-0" aria-hidden="true" /><span class="min-w-0 break-words">{question}</span>
        </button>
      {/each}
    </div>
  {/if}
  <p class="mt-5 text-center text-body-sm text-muted-foreground">
    Try <button type="button" class="chatty-command" onclick={() => onCommand("/status")}>/status</button>, <button type="button" class="chatty-command" onclick={() => onCommand("@")}>@</button> to point at something, or <button type="button" class="chatty-command" onclick={onHelp}>/help</button>
  </p>
</div>

<style>
  .starter-row { display: flex; width: 100%; align-items: flex-start; gap: .625rem; border: 1px solid hsl(var(--border)); border-radius: var(--radius-sm); background: hsl(var(--card)); padding: .625rem .75rem; text-align: left; font-size: .875rem; line-height: 1.25rem; transition: background-color var(--dur, .12s); }
  .starter-row:hover:not(:disabled) { background: hsl(var(--accent)); }
  .starter-row:hover:not(:disabled) .starter-ask { color: hsl(var(--primary)); }
  /* Disabled without opacity (ACC-2): readable text, a quiet surface, no "Ask". */
  .starter-row:disabled { cursor: not-allowed; background: hsl(var(--muted)); }
  .starter-row:disabled .starter-ask { visibility: hidden; }
  .starter-row:focus-visible, .chatty-command:focus-visible { outline: 2px solid hsl(var(--ring)); outline-offset: 2px; }
  .tone-danger :global(.tone-icon) { color: hsl(var(--destructive)); }
  .tone-warning :global(.tone-icon) { color: hsl(var(--warning)); }
  .tone-info :global(.tone-icon) { color: hsl(var(--info)); }
  .starter-retry { border-radius: var(--radius-sm); padding: .125rem .5rem; font-weight: 500; color: hsl(var(--primary)); text-decoration-line: underline; text-underline-offset: 4px; }
  .starter-retry:focus-visible { outline: 2px solid hsl(var(--ring)); outline-offset: 2px; }
  .starter-ask { display: inline-flex; align-items: center; gap: .25rem; align-self: center; flex-shrink: 0; font-size: .875rem; font-weight: 500; color: hsl(var(--foreground)); }
  .chatty-command { border-radius: var(--radius-sm); background: hsl(var(--muted)); padding: 0 .375rem; font-family: var(--font-mono, ui-monospace, monospace); color: hsl(var(--foreground)); }
  .chatty-command:hover { background: hsl(var(--accent)); }
  @media (any-pointer: coarse) { .chatty-command, .starter-retry { min-height: 44px; min-width: 44px; } .starter-retry { display: inline-flex; align-items: center; } }
  /* In a narrow column the chips would mix natural-width and wrapped full-width ones; make them one even stack. */
  .starter-questions { container-type: inline-size; }
  @container (max-width: 22rem) { .starter-questions :global(.chatty-suggestion) { width: 100%; } }
</style>
