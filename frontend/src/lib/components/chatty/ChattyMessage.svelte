<script lang="ts">
  /**
   * One message of the Chatty timeline: the operator's request, or the body of
   * Chatty's answer/question (its turn frame shows who answered and when): verified links, action
   * buttons (expanding into the inline change card), live entity cards,
   * follow-up suggestions and sources. Model IDs live in Details, not in the header.
   */
  import { resolve } from "$app/paths";
  import type { ChattyElement, ChattyEvent } from "#lib/api/chatty.ts";
  import { engineLabel, isEngine } from "#lib/constants/engines.ts";
  import MessageFrame from "#lib/components/portal/MessageFrame.svelte";
  import MarkdownBody from "#lib/components/portal/MarkdownBody.svelte";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { CopyButton } from "#lib/components/ui/copy-button/index.ts";
  import { tick } from "svelte";
  import { chattyPath, entityCard, type EntityCardData } from "./elements";
  import type { ProposalCards } from "./proposals.svelte";
  import EntityCard from "./EntityCard.svelte";
  import { actionPath, chattyAction, isExpired, type ChattyActionElement } from "./actions";
  import ActionProposal from "./ActionProposal.svelte";
  import ArrowRight from "@lucide/svelte/icons/arrow-right";
  import BookOpen from "@lucide/svelte/icons/book-open";
  import ChevronDown from "@lucide/svelte/icons/chevron-down";
  import ChevronRight from "@lucide/svelte/icons/chevron-right";
  import FolderKanban from "@lucide/svelte/icons/folder-kanban";
  import Library from "@lucide/svelte/icons/library";
  import ListFilter from "@lucide/svelte/icons/list-filter";
  import MessageSquarePlus from "@lucide/svelte/icons/message-square-plus";
  import PencilLine from "@lucide/svelte/icons/pencil-line";
  import Play from "@lucide/svelte/icons/play";
  import RotateCcw from "@lucide/svelte/icons/rotate-ccw";
  import Server from "@lucide/svelte/icons/server";
  import TriangleAlert from "@lucide/svelte/icons/triangle-alert";
  import UserRoundCog from "@lucide/svelte/icons/user-round-cog";
  import Waypoints from "@lucide/svelte/icons/waypoints";

  type Props = {
    event: ChattyEvent;
    /** Suggestions and Retry belong to the newest answer only (INT-8). */
    latest: boolean;
    /** The question is the current one and may still be answered. */
    asking: boolean;
    canSend: boolean;
    clock: number;
    retryable: boolean;
    /** Open action-button cards and their state, owned by the panel so a minimize keeps them. */
    proposals: ProposalCards;
    onSend: (text: string) => void;
    onRetry: () => void;
    onOther: () => void;
    onNavigate: (event: MouseEvent, path: string) => void;
    /** An archived conversation: links stay, nothing in it can be sent, retried or confirmed. */
    readOnly?: boolean;
  };
  let { event, latest, asking, canSend, clock, retryable, proposals, onSend, onRetry, onOther, onNavigate, readOnly = false }: Props = $props();

  type LinkElement = Extract<ChattyElement, { type: "link" }>;
  const elements = $derived(event.body.elements ?? []);
  const links = $derived(elements.filter((e): e is LinkElement => e?.type === "link" && typeof e.label === "string" && !!chattyPath(e.path)));
  const suggestions = $derived(latest ? elements.flatMap((e) => (e?.type === "suggestion" && typeof e.text === "string" && e.text.trim() ? [e.text] : [])) : []);
  const buttons = $derived(elements.flatMap((e) => { const action = chattyAction(e); return action && (readOnly ? action.risk === "safe" && actionPath(action) : action.risk !== "safe" || actionPath(action)) ? [action] : []; }));
  const cards = $derived(elements.flatMap((e) => { const card = entityCard(e); return card ? [card] : []; }) as EntityCardData[]);
  const riskIcons = { safe: ListFilter, confirm: Play, danger: TriangleAlert } as const;
  const riskHint = { safe: "", confirm: " (asks for confirmation)", danger: " (dangerous: type the name to confirm)" } as const;
  const linkIcons: Record<string, typeof ArrowRight> = { host: Server, project: FolderKanban, skill: Library, subagent: Library, command: Library, "output-style": Library, workflow: Waypoints, workflow_run: Waypoints, account: UserRoundCog, manual: BookOpen };
  let actionGroup = $state<HTMLElement>();
  const engine = $derived(typeof event.body.engine === "string" && isEngine(event.body.engine) ? event.body.engine : null);

  function runAction(e: MouseEvent, action: ChattyActionElement) {
    const path = action.risk === "safe" ? actionPath(action) : null;
    if (path) return void onNavigate(e, path);
    if (action.risk === "safe" || isExpired(action, clock)) return;
    proposals.open(action.proposal);
  }
  /** "Not now" / "Close" folds the card and returns focus to the button that opened it. */
  async function closeProposal(action: ChattyActionElement) {
    const index = buttons.indexOf(action);
    proposals.close(action.proposal);
    await tick();
    (actionGroup?.querySelectorAll<HTMLElement>("[data-chatty-action]")[index])?.focus();
  }
</script>

{#if event.kind === "user"}
  <MessageFrame id={`chatty-event-${event.id}`} name="You" createdAt={event.createdAt} muted class="my-3 ml-8 w-auto max-w-none">
    <p class="whitespace-pre-wrap break-words text-body">{event.body.text}</p>
  </MessageFrame>
{:else}
  <!-- Chatty's side sits inside its turn's MessageFrame (Chatty.svelte), which carries the name row. -->
  <div id={`chatty-event-${event.id}`} tabindex="-1" class="chatty-reply my-2 min-w-0 text-body-sm focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring">
    <div class="chatty-prose min-w-0 text-body"><MarkdownBody text={event.body.text ?? ""} /></div>

    {#if event.kind === "question" && asking && (event.body.options ?? []).length}
      <div class="mt-3 flex flex-wrap gap-2" role="group" aria-label="Answers to Chatty's question">
        {#each event.body.options ?? [] as option (option)}
          <button type="button" class="chatty-element chatty-suggestion" disabled={!canSend} onclick={() => onSend(option)}><span class="min-w-0 break-words">{option}</span></button>
        {/each}
        <button type="button" class="chatty-element chatty-suggestion" onclick={onOther}><PencilLine size={16} class="shrink-0" aria-hidden="true" /><span>Other…</span></button>
      </div>
    {/if}

    {#each cards as card (`${card.kind}:${card.path}`)}<EntityCard {card} asOf={event.createdAt} {onNavigate} />{/each}

    {#if links.length}
      <div class="mt-3 flex flex-wrap gap-2" role="group" aria-label="Links from Chatty's answer">
        {#each links as link (link.path)}
          {@const Icon = linkIcons[link.kind] ?? ArrowRight}
          <Button href={resolve(link.path.slice(1))} variant="outline" size="sm" class="chatty-element max-w-full justify-start text-left" onclick={(e: MouseEvent) => onNavigate(e, link.path)}>
            <Icon size={16} aria-hidden="true" class="shrink-0" /><span class="min-w-0 break-words">{link.label}</span>
          </Button>
        {/each}
      </div>
    {/if}

    {#if buttons.length}
      <div bind:this={actionGroup} class="mt-3 flex flex-wrap gap-2" role="group" aria-label="Actions from Chatty's answer">
        {#each buttons as action (action.proposal)}
          {@const Icon = riskIcons[action.risk]}
          {@const path = action.risk === "safe" ? actionPath(action) : null}
          {#if path}
            <Button href={resolve(path.slice(1))} variant="outline" size="sm" data-chatty-action class="chatty-element max-w-full justify-start text-left" onclick={(e: MouseEvent) => runAction(e, action)}>
              <Icon size={16} aria-hidden="true" class="shrink-0" /><span class="min-w-0 break-words">{action.label}</span>
            </Button>
          {:else}
            {@const expired = isExpired(action, clock)}
            <Button variant="secondary" size="sm" class="chatty-element max-w-full justify-start text-left {action.risk === 'danger' ? 'chatty-action-danger' : ''}" disabled={expired} data-chatty-action aria-expanded={proposals.isOpen(action.proposal)} onclick={(e: MouseEvent) => runAction(e, action)}>
              <Icon size={16} aria-hidden="true" class="shrink-0" /><span class="min-w-0 break-words">{action.label}<span class="sr-only">{riskHint[action.risk]}{expired ? ", expired" : ""}</span></span>
              {#if !expired}<ChevronDown size={16} aria-hidden="true" class="shrink-0 transition-transform {proposals.isOpen(action.proposal) ? 'rotate-180' : ''}" />{/if}
            </Button>
          {/if}
        {/each}
      </div>
      {#if buttons.some((a) => a.risk !== "safe" && isExpired(a, clock))}<p class="mt-2 text-body-sm text-muted-foreground">Suggested actions stay valid for 15 minutes in this sign-in. Ask Chatty again to have them checked anew.</p>{/if}
      {#each buttons.filter((a) => proposals.isOpen(a.proposal)) as action (action.proposal)}
        <ActionProposal element={action} card={proposals.get(action.proposal)} now={clock} {onNavigate} onClose={() => void closeProposal(action)} />
      {/each}
    {/if}

    {#if suggestions.length}
      <div class="mt-3 flex flex-wrap gap-2" role="group" aria-label="Suggested follow-up questions">
        {#each suggestions as suggestion (suggestion)}
          <button type="button" class="chatty-element chatty-suggestion" disabled={!canSend} onclick={() => onSend(suggestion)}>
            <MessageSquarePlus size={16} aria-hidden="true" class="shrink-0" /><span class="min-w-0 break-words">{suggestion}</span>
          </button>
        {/each}
      </div>
    {/if}
    {#if event.body.elements_omitted}<p class="mt-2 text-body-sm text-muted-foreground">{event.body.elements_omitted === 1 ? "One link" : `${event.body.elements_omitted} links`} could not be verified and {event.body.elements_omitted === 1 ? "was" : "were"} left out.</p>{/if}

    {#if (event.body.sources ?? []).length}
      <div class="mt-3 flex min-w-0 flex-wrap items-start gap-x-2 gap-y-1 text-caption text-muted-foreground">
        <span class="py-1">Sources</span>
        {#each event.body.sources ?? [] as source (source.id)}
          <details class="chatty-source min-w-0 max-w-full">
            <summary class="inline-flex cursor-pointer items-center gap-1 rounded border px-2 py-1 hover:bg-accent hover:text-foreground"><ChevronRight size={14} class="chatty-disclosure shrink-0 transition-transform" aria-hidden="true" />{source.heading ? `${source.title} › ${source.heading}` : source.title}</summary>
            <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
            <div class="mt-1 max-h-48 overflow-y-auto whitespace-pre-wrap rounded border bg-muted/40 p-2 text-body-sm text-foreground" role="region" aria-label={`Excerpt: ${source.title}`} tabindex="0">{source.body}</div>
          </details>
        {/each}
      </div>
    {/if}
    {#if event.kind === "answer"}<footer class="mt-3 flex flex-wrap items-center gap-3 text-caption text-muted-foreground">{@render answerActions()}</footer>{/if}
  </div>
{/if}

{#snippet answerActions()}
        <CopyButton value={event.body.text ?? ""} label="Copy" aria-label="Copy answer" size="sm" variant="ghost" class="chatty-element h-8 px-2 text-caption" toastMessage="Answer copied" />
        {#if latest && retryable}
          <Button variant="ghost" size="sm" class="chatty-element h-8 px-2 text-caption" disabled={!canSend} onclick={onRetry}><RotateCcw size={14} aria-hidden="true" />Retry</Button>
        {/if}
        {#if event.body.model}
          <details class="chatty-details">
            <summary class="inline-flex cursor-pointer items-center gap-1 rounded px-1 hover:text-foreground"><ChevronRight size={14} class="chatty-disclosure shrink-0 transition-transform" aria-hidden="true" />Details</summary>
            <p class="mt-1 break-all">Answered by {engine ? engineLabel(engine) : "an engine"} with model <span class="font-mono">{event.body.model}</span>{event.body.fallback ? ", after an automatic fallback" : ""}.</p>
          </details>
        {/if}
{/snippet}

<style>
  /* An answer is a message, not a document: body size, no outer margins (like MessageContent, at 14 px). */
  .chatty-prose :global(.md-prose-tight) { font-size: inherit; line-height: 1.55; }
  .chatty-prose :global(.md-prose-tight p), .chatty-prose :global(.md-prose-tight ul), .chatty-prose :global(.md-prose-tight ol) { margin-block: .5em; }
  .chatty-prose :global(.md-prose-tight > :first-child) { margin-top: 0; }
  .chatty-prose :global(.md-prose-tight > :last-child) { margin-bottom: 0; }
  .chatty-prose :global(.md-prose-tight h1), .chatty-prose :global(.md-prose-tight h2), .chatty-prose :global(.md-prose-tight h3) { font-size: 1.05em; margin-block: 1em .4em; }
</style>
