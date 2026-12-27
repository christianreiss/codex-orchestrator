<script lang="ts">
  /**
   * What Chatty says: its text, live cards, ways on, one quiet line about the answer, and replies the operator
   * can give with one click. Those stand at the right, where the operator's own messages are. An action button
   * opens the change card under it. The turn's frame around it says who speaks and when.
   */
  import { tick } from "svelte";
  import { slide } from "svelte/transition";
  import { resolve } from "$app/paths";
  import type { ChattyElement, ChattyEvent } from "#lib/api/chatty.ts";
  import { IconAction } from "#lib/components/page/index.ts";
  import MessageContent from "#lib/components/portal/MessageContent.svelte";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { CopyButton } from "#lib/components/ui/copy-button/index.ts";
  import { InfoTip } from "#lib/components/ui/tooltip/index.ts";
  import { engineLabel, isEngine } from "#lib/constants/engines.ts";
  import { cn } from "#lib/utils/cn.ts";
  import { motionMs } from "#lib/utils/motion.ts";
  import ActionProposal from "./ActionProposal.svelte";
  import { actionPath, chattyAction, isExpired, type ChattyActionElement } from "./actions";
  import { chattyPath, entityCard, type EntityCardData } from "./elements";
  import EntityCard from "./EntityCard.svelte";
  import type { ProposalCards } from "./proposals.svelte";
  import ArrowRight from "@lucide/svelte/icons/arrow-right";
  import ChevronDown from "@lucide/svelte/icons/chevron-down";
  import Info from "@lucide/svelte/icons/info";
  import RotateCcw from "@lucide/svelte/icons/rotate-ccw";

  type Props = {
    event: ChattyEvent;
    /** Suggestions and Retry belong to the newest answer only (INT-8). */
    latest: boolean;
    /** The question is the current one and may still be answered. */
    asking: boolean;
    canSend: boolean;
    clock: number;
    retryable: boolean;
    /** Open change cards and their state, owned by the panel so that closing it keeps them. */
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
  const actions = $derived(elements.flatMap((e) => { const action = chattyAction(e); return action && (readOnly ? action.risk === "safe" && actionPath(action) : action.risk !== "safe" || actionPath(action)) ? [action] : []; }));
  const cards = $derived(elements.flatMap((e) => { const card = entityCard(e); return card ? [card] : []; }) as EntityCardData[]);
  const options = $derived(event.kind === "question" && asking ? (event.body.options ?? []) : []);
  const sources = $derived(event.body.sources ?? []);
  const omitted = $derived(event.body.elements_omitted ?? 0);
  const engine = $derived(typeof event.body.engine === "string" && isEngine(event.body.engine) ? engineLabel(event.body.engine) : null);
  /** A reply the operator can give with one click: the shape of their own message, not yet said. */
  const REPLY = "chatty-reply-pill inline-flex min-h-9 max-w-full items-center rounded-2xl rounded-br-md border bg-background px-3.5 py-1.5 text-left text-body text-foreground outline-hidden transition-colors duration-operator hover:border-primary/50 hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:border-transparent disabled:bg-muted disabled:text-muted-foreground";
  /** The replies end where the operator's messages do: past the column that holds the time. */
  const REPLIES = "flex flex-wrap justify-end gap-2 pt-1 @xl/chat:-mr-[5.25rem]";
  const riskHint = { safe: "", confirm: " (asks for confirmation)", danger: " (dangerous: type the name to confirm)" } as const;
  let sourcesOpen = $state(false);
  let actionGroup = $state<HTMLElement>();

  /** "Not now" and "Close" fold the card and return the focus to the button that opened it. */
  async function closeProposal(action: ChattyActionElement) {
    const index = actions.indexOf(action);
    proposals.close(action.proposal);
    await tick();
    actionGroup?.querySelectorAll<HTMLElement>("[data-chatty-action]")[index]?.focus();
  }
</script>

<div id={`chatty-event-${event.id}`} tabindex="-1" data-row class="chatty-reply min-w-0 space-y-3 rounded-md outline-hidden focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-4 focus-visible:ring-offset-background">
  <MessageContent text={event.body.text ?? ""} size="inherit" />

  {#each cards as card (`${card.kind}:${card.path}`)}<EntityCard {card} asOf={event.createdAt} {onNavigate} />{/each}

  {#if links.length}
    <div class="flex flex-wrap gap-x-5 gap-y-1" role="group" aria-label="Links from Chatty's answer">
      {#each links as link (link.path)}{@render wayOn(link.path, link.label)}{/each}
    </div>
  {/if}

  {#if actions.length}
    <div bind:this={actionGroup} class="flex flex-wrap items-center gap-x-3 gap-y-2" role="group" aria-label="Actions from Chatty's answer">
      {#each actions as action (action.proposal)}
        {@const path = action.risk === "safe" ? actionPath(action) : null}
        {#if path}{@render wayOn(path, action.label, true)}
        {:else if action.risk !== "safe"}
          {@const expired = isExpired(action, clock)}
          {@const open = proposals.isOpen(action.proposal)}
          <Button variant="outline" size="sm" class={cn("h-auto min-h-8 max-w-full whitespace-normal py-1 text-left", action.risk === "danger" && "text-destructive hover:text-destructive")} disabled={expired} data-chatty-action aria-expanded={open} onclick={() => { if (open) void closeProposal(action); else proposals.open(action.proposal); }}>
            <span class="min-w-0 break-words">{action.label}<span class="sr-only">{riskHint[action.risk]}{expired ? ", expired" : ""}</span></span>
            {#if !expired}<ChevronDown class={cn("h-3.5 w-3.5 transition-transform duration-operator", open && "rotate-180")} aria-hidden="true" />{/if}
          </Button>
        {/if}
      {/each}
    </div>
    {#if actions.some((a) => a.risk !== "safe" && isExpired(a, clock))}<p class="text-body-sm text-muted-foreground">Suggested actions stay valid for 15 minutes. Ask again for a fresh one.</p>{/if}
    {#each actions.filter((a) => proposals.isOpen(a.proposal)) as action (action.proposal)}
      <ActionProposal element={action} card={proposals.get(action.proposal)} now={clock} {onNavigate} onClose={() => void closeProposal(action)} />
    {/each}
  {/if}

  {#if omitted}<p class="text-body-sm text-muted-foreground">{omitted === 1 ? "One link" : `${omitted} links`} could not be verified and {omitted === 1 ? "was" : "were"} left out.</p>{/if}

  {#if event.kind === "answer"}
    <!-- Under an older answer the line comes out under the pointer and with the focus, in the gap before the next turn. -->
    <footer class={cn("chatty-foot -ml-2 flex flex-wrap items-center gap-x-1 text-body-sm text-muted-foreground", !latest && "row-actions", !latest && !sourcesOpen && "pointer-fine:-mb-7")}>
      <CopyButton value={event.body.text ?? ""} aria-label="Copy answer" title="Copy answer" size="icon-sm" variant="ghost" class="text-muted-foreground hover:text-foreground" toastMessage="Answer copied" />
      {#if latest && retryable}<IconAction label="Retry" size="sm" disabled={!canSend} onclick={onRetry}><RotateCcw /></IconAction>{/if}
      {#if engine}<span class="ml-1">{engine}{event.body.fallback ? " · fallback" : ""}</span>{/if}
      {#if event.body.model}
        <InfoTip label="About this answer" class="min-w-6 justify-center text-muted-foreground hover:text-foreground">
          <Info class="h-3.5 w-3.5" aria-hidden="true" />
          {#snippet content()}<p>Answered by <span class="font-mono">{event.body.model}</span>{event.body.fallback ? ", because the engine you chose was unavailable" : ""}.</p>{/snippet}
        </InfoTip>
      {/if}
      {#if sources.length}
        <button type="button" class="ml-1 inline-flex min-h-7 items-center gap-1 rounded-md px-2 outline-hidden transition-colors hover:bg-secondary hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring" aria-expanded={sourcesOpen} onclick={() => (sourcesOpen = !sourcesOpen)}>
          {sources.length === 1 ? "1 source" : `${sources.length} sources`}<ChevronDown class={cn("h-3.5 w-3.5 transition-transform duration-200", sourcesOpen && "rotate-180")} aria-hidden="true" />
        </button>
      {/if}
    </footer>
    {#if sourcesOpen}
      <ul class="space-y-3 rounded-xl bg-muted px-4 py-3 text-body-sm" aria-label="Sources" transition:slide={{ duration: motionMs(180) }}>
        {#each sources as source (source.id)}
          <li>
            <p class="font-medium">{source.heading ? `${source.title} › ${source.heading}` : source.title}</p>
            <!-- svelte-ignore a11y_no_noninteractive_tabindex (a long excerpt scrolls, also by keyboard) -->
            <div class="mt-1 max-h-48 overflow-y-auto whitespace-pre-wrap break-words rounded-sm text-muted-foreground outline-hidden focus-visible:ring-2 focus-visible:ring-ring" role="region" aria-label={`Excerpt: ${source.title}`} tabindex="0">{source.body}</div>
          </li>
        {/each}
      </ul>
    {/if}
  {/if}

  {#if options.length}
    <div class={REPLIES} role="group" aria-label="Answers to Chatty's question">
      {#each options as option (option)}{@render reply(option)}{/each}
      <button type="button" class={cn(REPLY, "border-dashed text-muted-foreground hover:text-foreground")} onclick={onOther}>Other…</button>
    </div>
  {:else if suggestions.length}
    <div class={REPLIES} role="group" aria-label="Suggested follow-up questions">
      {#each suggestions as suggestion (suggestion)}{@render reply(suggestion)}{/each}
    </div>
  {/if}
</div>

{#snippet wayOn(path: string, label: string, action = false)}
  <a href={resolve(path.slice(1))} class="group/way inline-flex min-h-7 max-w-full items-center gap-1.5 rounded-sm text-body font-medium text-primary outline-hidden focus-visible:ring-2 focus-visible:ring-ring" data-chatty-action={action ? "" : undefined} onclick={(e) => onNavigate(e, path)}><span class="min-w-0 break-words underline-offset-4 group-hover/way:underline">{label}</span><ArrowRight class="h-3.5 w-3.5 shrink-0 transition-transform duration-operator group-hover/way:translate-x-0.5" aria-hidden="true" /></a>
{/snippet}

{#snippet reply(text: string)}<button type="button" class={REPLY} disabled={!canSend} onclick={() => onSend(text)}>{text}</button>{/snippet}
