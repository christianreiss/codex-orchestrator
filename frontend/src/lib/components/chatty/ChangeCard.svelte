<script lang="ts">
  /**
   * The one confirmation grammar for every Chatty mutation (INT-4): an inline
   * card in the timeline, never a dialog over the panel. It is used both for
   * changes Chatty's server carries out after approval and for console action
   * buttons the page's own endpoint carries out. Everything shown is
   * server-built copy; raw request data sits only under "Technical details".
   */
  import { base } from "$app/paths";
  import { formatDateTime, formatTime } from "$lib/utils/format";
  import type { ChattyPreview } from "$lib/api/chatty";
  import type { CardState } from "./presentation";
  import { Button } from "$lib/components/ui/button";
  import { ReadonlyCodeBlock } from "$lib/components/ui/code-block";
  import ArrowRight from "@lucide/svelte/icons/arrow-right";
  import Check from "@lucide/svelte/icons/check";
  import CircleAlert from "@lucide/svelte/icons/circle-alert";
  import CircleHelp from "@lucide/svelte/icons/circle-help";
  import ExternalLink from "@lucide/svelte/icons/external-link";
  import FilePen from "@lucide/svelte/icons/file-pen";
  import LoaderCircle from "@lucide/svelte/icons/loader-circle";
  import TriangleAlert from "@lucide/svelte/icons/triangle-alert";
  import Undo2 from "@lucide/svelte/icons/undo-2";

  type Props = {
    domId: string;
    preview: ChattyPreview;
    cardState: CardState;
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
  };
  let {
    domId, preview, cardState, expiresAt = null, now = Date.now(), busy = false, error = null, summary = [], note = null, receiptAt = null,
    footnote, withNote = true, technical = null, onConfirm, onReject, onNavigate,
  }: Props = $props();

  const danger = $derived(preview.risk === "danger");
  const expired = $derived(!!expiresAt && Date.parse(expiresAt) <= now);
  const live = $derived(cardState === "pending" && !expired);
  let typed = $state("");
  let declining = $state(false);
  let reason = $state("");
  const typedOk = $derived(!danger || !preview.confirm_text || typed.trim() === preview.confirm_text);
  const technicalText = $derived(technical ? JSON.stringify(technical, null, 2) : "");
  const caption = $derived(
    cardState === "checking" ? "Checking the current state…"
    : live ? (danger ? "Dangerous change · needs your OK" : "Change · needs your OK")
    : cardState === "applied" ? "Change · done"
    : cardState === "approved" ? "Change · approved"
    : cardState === "rejected" ? "Change · not carried out"
    : cardState === "refused" ? "Change · not carried out"
    : cardState === "unknown" ? "Change · outcome unknown"
    : "Change · no longer pending",
  );
  // The API sends a console path relative to /admin ("/hosts/8"); a single leading slash only.
  const path = $derived.by(() => {
    const raw = preview.target?.href;
    if (!raw || !/^\/[A-Za-z0-9]/.test(raw)) return null;
    return raw.startsWith("/admin/") ? raw.slice("/admin".length) : raw;
  });
  const href = $derived(path ? `${base}${path}` : null);
  function open(event: MouseEvent) { if (path) onNavigate?.(event, path); }
  /** Server receipt lines are self-describing ("Not carried out: <title>", reason); drop the one that repeats the heading. */
  function outcomeText(lead: string, fallback: string) {
    const lines = summary.filter((line) => line !== `${lead}: ${preview.title}`);
    if (!lines.length) return `${lead}. ${fallback}`;
    return lines[0]!.startsWith(lead) ? lines.join(" ") : `${lead}: ${lines.join(" ")}`;
  }
</script>

<section id={domId} tabindex="-1" aria-labelledby={`${domId}-title`}
  class="chatty-card my-3 min-w-0 rounded-lg border bg-card p-3 text-body focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring {live && danger ? 'border-destructive' : live ? 'border-primary/50' : ''}">
  <header class="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-caption">
    {#if live && danger}<TriangleAlert size={16} class="shrink-0 text-destructive" aria-hidden="true" />{:else}<FilePen size={16} class="shrink-0 text-muted-foreground" aria-hidden="true" />{/if}
    <span class="min-w-0 flex-1 font-medium {live && danger ? 'text-destructive' : live ? 'text-primary' : 'text-muted-foreground'}">{caption}</span>
  </header>

  <h3 id={`${domId}-title`} class="mt-2 break-words text-body font-semibold">{preview.title}</h3>
  {#if preview.target}
    <p class="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-2 text-body-sm text-muted-foreground">
      <span class="min-w-0 break-all">{preview.target.label} · <span class="text-foreground">{preview.target.name}</span></span>
      {#if href}<a class="inline-flex items-center gap-1 text-primary underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" href={href} onclick={open}>Open<ExternalLink size={14} aria-hidden="true" /></a>{/if}
    </p>
  {/if}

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
      <summary class="cursor-pointer text-muted-foreground hover:text-foreground">Technical details</summary>
      <ReadonlyCodeBlock class="mt-2" value={technicalText} label="Request and changed fields" rows={3} wrap />
    </details>
  {/if}

  {#if cardState === "checking"}
    <p class="mt-3 flex items-center gap-2 text-body-sm text-muted-foreground"><LoaderCircle size={16} class="chatty-spin shrink-0" aria-hidden="true" />Checking the suggestion against the current state…</p>
  {:else if cardState === "pending" && expired}
    <p class="mt-3 text-body-sm text-muted-foreground">This proposal expired. Ask Chatty again to have it prepared anew.</p>
  {:else if live}
    {#if danger && preview.confirm_text}
      <div class="mt-3 space-y-1.5">
        <label for={`${domId}-confirm`} class="block text-body-sm">Type <span class="break-all font-mono font-medium">{preview.confirm_text}</span> to confirm</label>
        <input id={`${domId}-confirm`} bind:value={typed} autocomplete="off" spellcheck="false" disabled={busy}
          class="chatty-input w-full min-w-0 rounded border border-input bg-background px-3 py-1.5 font-mono focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" />
      </div>
    {/if}
    {#if declining}
      <form class="mt-3 space-y-2" onsubmit={(e) => { e.preventDefault(); onReject?.(reason.trim()); }}>
        <label for={`${domId}-note`} class="block text-body-sm">Anything Chatty should do instead? <span class="text-muted-foreground">(optional)</span></label>
        <input id={`${domId}-note`} bind:value={reason} maxlength="500" disabled={busy} placeholder="For example: only on web02"
          class="chatty-input w-full min-w-0 rounded border border-input bg-background px-3 py-1.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" />
        <div class="chatty-card-actions flex flex-wrap gap-2">
          <Button type="submit" variant="outline" disabled={busy} class="chatty-element">Leave it unchanged</Button>
          <Button type="button" variant="ghost" disabled={busy} class="chatty-element" onclick={() => { declining = false; }}>Back</Button>
        </div>
      </form>
    {:else}
      <div class="chatty-card-actions mt-3 flex flex-wrap gap-2">
        <Button variant={danger ? "destructive" : "default"} class="chatty-element chatty-confirm" disabled={busy || !typedOk} onclick={() => onConfirm?.(typed.trim())}>
          {#if busy}<LoaderCircle size={16} class="chatty-spin" aria-hidden="true" />{/if}{preview.confirm_label}
        </Button>
        <Button variant="outline" class="chatty-element chatty-not-now" disabled={busy} onclick={() => { if (withNote) declining = true; else onReject?.(""); }}>Not now</Button>
      </div>
    {/if}
    <p class="mt-2 text-caption text-muted-foreground">{#if expiresAt}Valid until <time datetime={expiresAt} title={formatDateTime(expiresAt)} aria-label={formatDateTime(expiresAt)}>{formatTime(expiresAt)}</time>.{" "}{/if}{footnote}</p>
  {:else if cardState === "approved"}
    <p class="mt-3 flex items-center gap-2 text-body-sm text-muted-foreground"><LoaderCircle size={16} class="chatty-spin shrink-0" aria-hidden="true" />Approved. Chatty is applying it…</p>
  {:else if cardState === "applied"}
    <div class="mt-3 flex items-start gap-2 rounded bg-success-muted px-3 py-2 text-body-sm text-success-muted-foreground">
      <Check size={16} class="mt-0.5 shrink-0" aria-hidden="true" />
      <div class="min-w-0 flex-1">
        {#each summary.length ? summary : ["Done."] as line (line)}<p class="break-words">{line}</p>{/each}
      </div>
      {#if receiptAt}<time class="shrink-0 text-caption" datetime={receiptAt} title={formatDateTime(receiptAt)} aria-label={formatDateTime(receiptAt)}>{formatTime(receiptAt)}</time>{/if}
    </div>
  {:else if cardState === "refused"}
    <p class="mt-3 flex items-start gap-2 rounded bg-destructive-muted px-3 py-2 text-body-sm text-destructive-muted-foreground"><CircleAlert size={16} class="mt-0.5 shrink-0" aria-hidden="true" /><span class="min-w-0 break-words">{outcomeText("Not carried out", "Nothing was changed; ask again to prepare a fresh change.")}</span></p>
  {:else if cardState === "unknown"}
    <p class="mt-3 flex items-start gap-2 rounded bg-warning-muted px-3 py-2 text-body-sm text-warning-muted-foreground"><CircleHelp size={16} class="mt-0.5 shrink-0" aria-hidden="true" /><span class="min-w-0 break-words">{outcomeText("Outcome unknown", "Check the target before you try again.")}</span></p>
  {:else if cardState === "rejected"}
    <div class="mt-3 flex items-start gap-2 text-body-sm text-muted-foreground">
      <Undo2 size={16} class="mt-0.5 shrink-0" aria-hidden="true" />
      <div class="min-w-0"><p>Not carried out. You said not now{note ? ":" : "."}</p>{#if note}<p class="mt-0.5 break-words italic text-foreground">“{note}”</p>{/if}</div>
    </div>
  {:else}
    <p class="mt-3 text-body-sm text-muted-foreground">No longer pending. The request ended or the proposal expired; nothing was changed by it.</p>
  {/if}

  {#if error}<p class="mt-2 flex items-start gap-1.5 text-body-sm text-destructive" role="alert"><CircleAlert size={16} class="mt-0.5 shrink-0" aria-hidden="true" /><span class="min-w-0 break-words">{error}</span></p>{/if}
</section>

<style>
  .chatty-input { font-size: 1rem; line-height: 1.5rem; }
  :global(.chatty-spin) { animation: chatty-spin 1s linear infinite; }
  @keyframes chatty-spin { to { transform: rotate(360deg); } }
  @media (prefers-reduced-motion: reduce) { :global(.chatty-spin) { animation: none; } }
  @media (max-width: 390px) { .chatty-card-actions :global(button) { width: 100%; } }
</style>
