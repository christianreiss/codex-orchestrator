<script lang="ts">
  /**
   * The one confirmation grammar for every Chatty mutation (INT-4): an inline
   * card in the timeline, never a dialog over the panel. It is used both for
   * changes Chatty's server carries out after approval and for console action
   * buttons the page's own endpoint carries out. Everything shown is
   * server-built copy; raw request data sits only under "Technical details".
   */
  import { tick } from "svelte";
  import { resolve } from "$app/paths";
  import { formatDateTime, formatTime } from "#lib/utils/format.ts";
  import type { ChattyPreview } from "#lib/api/chatty.ts";
  import type { ProposalCardState } from "./proposals.svelte";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { ReadonlyCodeBlock } from "#lib/components/ui/code-block/index.ts";
  import ArrowRight from "@lucide/svelte/icons/arrow-right";
  import Check from "@lucide/svelte/icons/check";
  import ChevronRight from "@lucide/svelte/icons/chevron-right";
  import FilePen from "@lucide/svelte/icons/file-pen";
  import LoaderCircle from "@lucide/svelte/icons/loader-circle";
  import Lock from "@lucide/svelte/icons/lock";
  import Undo2 from "@lucide/svelte/icons/undo-2";
  import { TONE_ICON } from "./tones";
  const WarningIcon = TONE_ICON.warning, DangerIcon = TONE_ICON.danger;

  type Props = {
    domId: string;
    preview: ChattyPreview;
    cardState: ProposalCardState;
    expiresAt?: string | null;
    now?: number;
    busy?: boolean;
    error?: string | null;
    /** Receipt copy for a finished card. */
    summary?: string[];
    note?: string | null;
    receiptAt?: string | null;
    /** Who executes the change, shown under the buttons. */
    footnote: string;
    /** "Not now" collects an optional note that Chatty answers (server actions only). */
    withNote?: boolean;
    technical?: Record<string, unknown> | null;
    onConfirm?: (confirmText: string) => void;
    onReject?: (note: string) => void;
    onNavigate?: (event: MouseEvent, path: string) => void;
    /** The server check did not answer (`check_failed`): check again. */
    onRecheck?: () => void;
    /** What the operator typed (name, note), kept by the panel so minimizing does not lose it (INT-3). */
    draftInputs?: { typed: string; note: string; declining: boolean };
  };
  let {
    domId, preview, cardState, expiresAt = null, now = Date.now(), busy = false, error = null, summary = [], note = null, receiptAt = null,
    footnote, withNote = true, technical = null, onConfirm, onReject, onNavigate, onRecheck, draftInputs = $bindable(),
  }: Props = $props();

  const danger = $derived(preview.risk === "danger");
  const expired = $derived(!!expiresAt && Date.parse(expiresAt) <= now);
  const live = $derived(cardState === "pending" && !expired);
  /** A settled card folds to its receipt; the change itself stays one click away. */
  const finished = $derived(["applied", "rejected", "refused", "unknown", "closed"].includes(cardState));
  let showChange = $state(false);
  // svelte-ignore state_referenced_locally
  let typed = $state(draftInputs?.typed ?? "");
  // svelte-ignore state_referenced_locally
  let declining = $state(draftInputs?.declining ?? false);
  // svelte-ignore state_referenced_locally
  let reason = $state(draftInputs?.note ?? "");
  $effect(() => { draftInputs = { typed, note: reason, declining }; });
  // When the decision settles while focus was inside the card, keep the operator's place on the card itself.
  // focusInside tracks focus before the decision, so a background settle never pulls focus from the page (INT-5);
  // it stays true when the focused button is disabled or removed while it held focus.
  let wasLive = false;
  let focusInside = false;
  $effect(() => {
    const now = live;
    if (wasLive && !now && section && focusInside && (section.contains(document.activeElement) || document.activeElement === document.body)) section.focus();
    wasLive = now;
  });
  let noteInput = $state<HTMLInputElement>();
  let section = $state<HTMLElement>();
  // Focus follows each step of the decision (INT-4, ACC-1): note field, back to "Not now".
  async function decline() { declining = true; await tick(); noteInput?.focus(); }
  async function back() { declining = false; await tick(); (section?.querySelector(".chatty-not-now") as HTMLElement | null)?.focus(); }
  const typedOk = $derived(!danger || !preview.confirm_text || typed.trim() === preview.confirm_text);
  const technicalText = $derived(technical ? JSON.stringify(technical, null, 2) : "");
  /** "Show the change" only offers something when there is something to show. */
  const hasDetail = $derived(preview.changes.length > 0 || preview.consequences.length > 0 || !!technicalText);
  const caption = $derived(
    cardState === "checking" ? "Change · checking"
    : cardState === "check_failed" ? "Change · not checked"
    : live ? (danger ? "Dangerous change · needs your OK" : "Change · needs your OK")
    : cardState === "applied" ? "Change · done"
    : cardState === "approved" ? "Change · approved"
    : cardState === "rejected" ? "Change · declined"
    : cardState === "refused" ? "Change · refused"
    : cardState === "unknown" ? "Change · outcome unknown"
    : "Change · no longer pending",
  );
  // The API sends a console path relative to /admin ("/hosts/8"); a single leading slash only.
  const path = $derived.by(() => {
    const raw = preview.target?.href;
    if (!raw || !/^\/[A-Za-z0-9]/.test(raw)) return null;
    return raw.startsWith("/admin/") ? raw.slice("/admin".length) : raw;
  });
  const href = $derived(path ? resolve(path.slice(1)) : null);
  function open(event: MouseEvent) { if (path) onNavigate?.(event, path); }
  /** Server receipt lines are self-describing ("Not carried out: <title>", reason); drop the one that repeats the heading. */
  function outcomeText(lead: string, fallback: string) {
    const lines = summary.filter((line) => line !== `${lead}: ${preview.title}`);
    if (!lines.length) return `${lead}. ${fallback}`;
    return lines[0]!.startsWith(lead) ? lines.join(" ") : `${lead}: ${lines.join(" ")}`;
  }
</script>

<section bind:this={section} id={domId} tabindex="-1" aria-labelledby={`${domId}-title`} onfocusin={() => (focusInside = true)} onfocusout={(e) => { if (!section?.contains(e.relatedTarget as Node | null)) focusInside = false; }}
  class="chatty-card my-3 min-w-0 rounded-lg border bg-card p-3 text-body focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring {live && danger ? 'border-destructive' : live ? 'border-primary/50' : ''}"><!-- slop-ok: focus-visible:ring-2 replaces the outline on the card section -->
  <header class="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-caption">
    {#if live && danger}<DangerIcon size={16} class="shrink-0 text-destructive" aria-hidden="true" />{:else}<FilePen size={16} class="shrink-0 text-muted-foreground" aria-hidden="true" />{/if}
    <span class="min-w-0 flex-1 font-medium {live && danger ? 'text-destructive' : live ? 'text-primary' : 'text-muted-foreground'}">{caption}</span>
  </header>

  <h3 id={`${domId}-title`} class="mt-2 break-words text-body font-semibold">{preview.title}</h3>
  {#if preview.target}
    <p class="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-2 text-body-sm text-muted-foreground">
      <span class="min-w-0 break-all">{preview.target.label} · <span class="text-foreground">{preview.target.name}</span></span>
      {#if href}<a class="inline-flex items-center gap-1 text-primary underline-offset-4 hover:underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring" href={href} onclick={open} aria-label={`Open ${preview.target.label.toLowerCase()} ${preview.target.name}`}>Open</a>{/if}
    </p>
  {/if}

  {#if !finished}{@render changeDetail()}{/if}

  {#if cardState === "checking"}
    <p class="mt-3 flex items-center gap-2 text-body-sm text-muted-foreground"><LoaderCircle size={16} class="chatty-spin shrink-0" aria-hidden="true" />Checking the suggestion against the current state…</p>
  {:else if cardState === "check_failed"}
    <div class="mt-3 flex items-start gap-2 rounded bg-warning-muted px-3 py-2 text-body-sm text-warning-muted-foreground">
      <WarningIcon size={16} class="mt-0.5 shrink-0" aria-hidden="true" />
      <p class="min-w-0 break-words">Chatty couldn't check this one, so nothing changed. The server didn't answer.</p>
    </div>
    <!-- A retry is not the loudest thing in the panel: quiet buttons, side by side. -->
    <div class="mt-3 flex flex-wrap gap-2">
      <Button variant="outline" size="sm" class="chatty-element chatty-recheck" onclick={() => onRecheck?.()}>Check again</Button>
      <Button variant="ghost" size="sm" class="chatty-element chatty-not-now" onclick={() => onReject?.("")}>Close</Button>
    </div>
  {:else if cardState === "pending" && expired}
    <p class="mt-3 text-body-sm text-muted-foreground">This proposal expired. Ask Chatty again to have it prepared anew.</p>
  {:else if live}
    {#if danger && preview.confirm_text && !declining}
      <div class="mt-3 space-y-1.5">
        <label for={`${domId}-confirm`} class="block text-body-sm">Type <span class="break-all font-mono font-medium">{preview.confirm_text}</span> to confirm</label>
        <input id={`${domId}-confirm`} bind:value={typed} autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck="false" disabled={busy}
          aria-describedby={typedOk ? undefined : `${domId}-lock`}
          class="chatty-input w-full min-w-0 rounded border border-input bg-background px-3 py-1.5 font-mono focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring" />
        {#if !typedOk}<p id={`${domId}-lock`} class="text-caption text-muted-foreground">The button unlocks when the name matches.</p>{/if}
      </div>
    {/if}
    {#if declining}
      <form class="mt-3 space-y-2" onsubmit={(e) => { e.preventDefault(); onReject?.(reason.trim()); }}>
        <label for={`${domId}-note`} class="block text-body-sm">Anything Chatty should do instead? <span class="text-muted-foreground">(optional)</span></label>
        <input id={`${domId}-note`} bind:this={noteInput} bind:value={reason} onkeydown={(e) => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); void back(); } }} maxlength="500" disabled={busy} placeholder="For example: only on web02"
          class="chatty-input w-full min-w-0 rounded border border-input bg-background px-3 py-1.5 placeholder:text-muted-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring" />
        <div class="chatty-card-actions flex flex-wrap gap-2">
          <Button type="submit" variant="outline" disabled={busy} class="chatty-element">Leave it unchanged</Button>
          <Button type="button" variant="ghost" disabled={busy} class="chatty-element" onclick={() => void back()}>Back</Button>
        </div>
      </form>
    {:else}
      <div class="chatty-card-actions mt-3 flex flex-wrap gap-2">
        <Button variant={danger ? (typedOk ? "destructive" : "outline") : "default"} class="chatty-element chatty-confirm {danger && !typedOk ? 'chatty-locked' : ''}" disabled={busy || !typedOk}
          aria-describedby={danger && !typedOk ? `${domId}-lock` : undefined} onclick={() => onConfirm?.(typed.trim())}>
          {#if busy}<LoaderCircle size={16} class="chatty-spin" aria-hidden="true" />{:else if danger && !typedOk}<Lock size={16} class="shrink-0" aria-hidden="true" />{/if}{preview.confirm_label}
        </Button>
        <Button variant="outline" class="chatty-element chatty-not-now" disabled={busy} onclick={() => { if (withNote) void decline(); else onReject?.(""); }}>Not now</Button>
      </div>
    {/if}
    <div class="mt-2 text-caption text-muted-foreground">{#if expiresAt}<p>Valid until <time datetime={expiresAt} title={formatDateTime(expiresAt)} aria-label={formatDateTime(expiresAt)}>{formatTime(expiresAt)}</time>.</p>{/if}<p>{footnote}</p></div>
  {:else if cardState === "approved"}
    <p class="mt-3 flex items-center gap-2 text-body-sm text-muted-foreground"><LoaderCircle size={16} class="chatty-spin shrink-0" aria-hidden="true" />Approved. Chatty is applying it…</p>
  {:else if cardState === "applied"}
    <div class="mt-3 flex items-start gap-2 rounded bg-success-muted px-3 py-2 text-body-sm text-success-muted-foreground">
      <Check size={16} class="mt-0.5 shrink-0" aria-hidden="true" />
      <div class="min-w-0 flex-1">
        <!-- The time sits on the first receipt line, so "Done." is said once (INT-5). -->
        {#each summary.length ? summary : ["Done."] as line, i (line)}<p class="flex flex-wrap items-baseline justify-between gap-x-3"><span class="min-w-0 break-words">{line}</span>{#if i === 0 && receiptAt}<time class="shrink-0 whitespace-nowrap text-caption" datetime={receiptAt} title={formatDateTime(receiptAt)} aria-label={`at ${formatDateTime(receiptAt)}`}>{formatTime(receiptAt)}</time>{/if}</p>{/each}
      </div>
    </div>
  {:else if cardState === "refused"}
    <p class="mt-3 flex items-start gap-2 rounded bg-destructive-muted px-3 py-2 text-body-sm text-destructive-muted-foreground"><DangerIcon size={16} class="mt-0.5 shrink-0" aria-hidden="true" /><span class="min-w-0 break-words">{outcomeText("Not carried out", "Nothing was changed; ask again to prepare a fresh change.")}</span></p>
  {:else if cardState === "unknown"}
    <p class="mt-3 flex items-start gap-2 rounded bg-warning-muted px-3 py-2 text-body-sm text-warning-muted-foreground"><WarningIcon size={16} class="mt-0.5 shrink-0" aria-hidden="true" /><span class="min-w-0 break-words">{outcomeText("Outcome unknown", "Check the target before you try again.")}</span></p>
  {:else if cardState === "rejected"}
    <div class="mt-3 flex items-start gap-2 text-body-sm text-muted-foreground">
      <Undo2 size={16} class="mt-0.5 shrink-0" aria-hidden="true" />
      <div class="min-w-0"><p>You said not now{note ? ":" : ", so nothing was changed."}</p>{#if note}<p class="mt-0.5 break-words italic text-foreground">“{note}”</p>{/if}</div>
    </div>
  {:else}
    <p class="mt-3 text-body-sm text-muted-foreground">The request ended or the proposal expired; nothing was changed by it.</p>
  {/if}

  {#if finished && hasDetail}
    <button type="button" class="chatty-element mt-2 inline-flex items-center gap-1 rounded px-1 py-0.5 text-body-sm text-muted-foreground hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
      aria-expanded={showChange} onclick={() => (showChange = !showChange)}>
      <ChevronRight size={16} class="shrink-0 transition-transform {showChange ? 'rotate-90' : ''}" aria-hidden="true" />{showChange ? "Hide the change" : "Show the change"}
    </button>
    {#if showChange}{@render changeDetail()}{/if}
  {/if}

  {#if error}<p class="mt-2 flex items-start gap-1.5 text-body-sm text-destructive" role="alert"><DangerIcon size={16} class="mt-0.5 shrink-0" aria-hidden="true" /><span class="min-w-0 break-words">{error}</span></p>{/if}
</section>

{#snippet changeDetail()}
  {#if preview.changes.length}
    <dl class="mt-3 space-y-2">
      {#each preview.changes as change (change.field)}
        <div class="grid min-w-0 gap-x-3 gap-y-0.5 sm:grid-cols-[7rem_1fr]">
          <dt class="text-body-sm text-muted-foreground">{change.label}</dt>
          <dd class="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-body-sm">
            <span class="min-w-0 break-words text-muted-foreground"><span class="sr-only">from </span>{change.before || "none"}</span>
            <ArrowRight size={14} class="shrink-0 text-muted-foreground" aria-hidden="true" />
            <span class="min-w-0 break-words font-medium"><span class="sr-only">to </span>{change.after || "none"}</span>
          </dd>
        </div>
      {/each}
    </dl>
  {/if}

  {#if preview.consequences.length}
    <div class="mt-3 grid min-w-0 gap-x-3 sm:grid-cols-[7rem_1fr]">
      <p class="text-body-sm text-muted-foreground">What happens</p>
      <ul class="space-y-1 text-body-sm">
        {#each preview.consequences as line (line)}<li class="break-words">{line}</li>{/each}
      </ul>
    </div>
  {/if}

  {#if technicalText}
    <details class="chatty-details mt-3 text-body-sm">
      <summary class="inline-flex cursor-pointer items-center gap-1 text-muted-foreground hover:text-foreground"><ChevronRight size={16} class="chatty-disclosure shrink-0 transition-transform" aria-hidden="true" />Technical details</summary>
      <ReadonlyCodeBlock class="mt-2" value={technicalText} label="Request and changed fields" rows={3} wrap />
    </details>
  {/if}
{/snippet}

<style>
  .chatty-input { font-size: 1rem; line-height: 1.5rem; }
  :global(.chatty-spin) { animation: chatty-spin 1s linear infinite; }
  @keyframes chatty-spin { to { transform: rotate(360deg); } }
  @media (prefers-reduced-motion: reduce) { :global(.chatty-spin) { animation: none; } }
  /* Stack the choices once the card is too narrow for both side by side (a long confirm label at 400 px). */
  .chatty-card { container-type: inline-size; }
  @container (max-width: 30rem) { .chatty-card-actions :global(button) { width: 100%; } }
  /* Locked danger confirm: still legible (ACC-2), clearly not yet active. */
  .chatty-card :global(.chatty-locked:disabled) { opacity: 1; border-color: hsl(var(--input)); background: hsl(var(--muted)); color: hsl(var(--muted-foreground)); }
</style>
