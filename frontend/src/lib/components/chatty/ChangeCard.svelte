<script lang="ts">
  /**
   * The one card for every change Chatty makes (INT-4): what, before and after, what happens, and one button.
   * It stands in the conversation, never in a dialog. Once decided it folds to its receipt. It serves changes
   * the server carries out after an OK and the console actions a page's own endpoint carries out. All words
   * are the server's; the raw request is only under "Details".
   */
  import { tick } from "svelte";
  import { slide } from "svelte/transition";
  import { resolve } from "$app/paths";
  import type { ChattyPreview } from "#lib/api/chatty.ts";
  import { StatusDot } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { ReadonlyCodeBlock } from "#lib/components/ui/code-block/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { cn } from "#lib/utils/cn.ts";
  import { formatDateTime, formatTime } from "#lib/utils/format.ts";
  import { motionMs } from "#lib/utils/motion.ts";
  import type { ProposalCardState } from "./proposals.svelte";
  import { TONE_ICON } from "./tones";
  import ArrowRight from "@lucide/svelte/icons/arrow-right";
  import ChevronDown from "@lucide/svelte/icons/chevron-down";
  import LoaderCircle from "@lucide/svelte/icons/loader-circle";
  import Minus from "@lucide/svelte/icons/minus";

  type Props = {
    domId: string;
    preview: ChattyPreview;
    cardState: ProposalCardState;
    expiresAt?: string | null;
    now?: number;
    busy?: boolean;
    error?: string | null;
    /** The receipt: what was done (it takes the title's place), then any detail. */
    summary?: string[];
    note?: string | null;
    receiptAt?: string | null;
    /** Who executes the change, under Details. */
    footnote: string;
    /** "Not now" collects an optional note that Chatty answers (server actions only). */
    withNote?: boolean;
    technical?: Record<string, unknown> | null;
    onConfirm?: (confirmText: string) => void;
    onReject?: (note: string) => void;
    onNavigate?: (event: MouseEvent, path: string) => void;
    /** The server check did not answer (`check_failed`): check again. */
    onRecheck?: () => void;
    /** What the operator typed (name, note), kept by the panel so that closing it does not lose it (INT-3). */
    /** Who prepared it, where it is not Chatty. */
    who?: string;
    heading?: "h2" | "h3";
    draftInputs?: { typed: string; note: string; declining: boolean };
  };
  let {
    domId, preview, cardState, expiresAt = null, now = Date.now(), busy = false, error = null, summary = [], note = null, receiptAt = null,
    footnote, withNote = true, technical = null, onConfirm, onReject, onNavigate, onRecheck, who = "Chatty", heading = "h3", draftInputs = $bindable(),
  }: Props = $props();

  const danger = $derived(preview.risk === "danger");
  const expired = $derived(!!expiresAt && Date.parse(expiresAt) <= now);
  const live = $derived(cardState === "pending" && !expired);
  /** Decided, or no longer to be decided: the card folds to its receipt, the change stays one click away. */
  const settled = $derived(["applied", "rejected", "refused", "unknown", "closed"].includes(cardState) || (cardState === "pending" && expired));
  let showChange = $state(false);
  let showDetails = $state(false);
  // svelte-ignore state_referenced_locally
  let typed = $state(draftInputs?.typed ?? "");
  // svelte-ignore state_referenced_locally
  let declining = $state(draftInputs?.declining ?? false);
  // svelte-ignore state_referenced_locally
  let reason = $state(draftInputs?.note ?? "");
  $effect(() => { draftInputs = { typed, note: reason, declining }; });
  // When the decision settles while the focus was inside the card, the operator keeps their place on the card itself.
  // focusInside tracks the focus before the decision, so a background change never pulls it from the page (INT-5);
  // it stays true when the focused button is disabled or removed while it held the focus.
  let wasLive = false;
  let focusInside = false;
  $effect(() => {
    const now = live;
    if (wasLive && !now && section && focusInside && (section.contains(document.activeElement) || document.activeElement === document.body)) section.focus();
    wasLive = now;
  });
  let noteInput = $state<HTMLInputElement | null>(null);
  let section = $state<HTMLElement>();
  // Focus follows each step of the decision (INT-4, ACC-1): note field, back to "Not now".
  async function decline() { declining = true; await tick(); noteInput?.focus(); }
  async function back() { declining = false; await tick(); section?.querySelector<HTMLElement>(".chatty-not-now")?.focus(); }
  const typedOk = $derived(!danger || !preview.confirm_text || typed.trim() === preview.confirm_text);
  const technicalText = $derived(technical ? JSON.stringify(technical, null, 2) : "");
  const hasChange = $derived(preview.changes.length > 0 || preview.consequences.length > 0 || !!technicalText);

  const caption = $derived(
    cardState === "checking" ? "Change · checking"
    : cardState === "check_failed" ? "Change · not checked"
    : cardState === "approved" ? "Change · approved"
    : danger ? "Dangerous change · needs your OK" : "Change · needs your OK",
  );
  /** Colour only where something went wrong or has to be looked at (VIS-4). */
  const Mark = $derived(cardState === "applied" ? TONE_ICON.success : cardState === "refused" ? TONE_ICON.danger : cardState === "unknown" ? TONE_ICON.warning : Minus);
  const markTone = $derived(cardState === "applied" ? "text-success" : cardState === "refused" ? "text-destructive" : cardState === "unknown" ? "text-warning" : "text-muted-foreground");
  /** The server's words for a failed change; the line that only repeats the title goes. */
  function outcomeText(lead: string, fallback: string) {
    const lines = summary.filter((line) => line !== `${lead}: ${preview.title}`);
    if (!lines.length) return `${lead}. ${fallback}`;
    return lines[0]!.startsWith(lead) ? lines.join(" ") : `${lead}: ${lines.join(" ")}`;
  }
  const receipt = $derived(
    cardState === "applied" ? summary.slice(1)
    : cardState === "refused" ? [outcomeText("Not carried out", "Nothing was changed; ask again to prepare a fresh change.")]
    : cardState === "unknown" ? [outcomeText("Outcome unknown", "Check the target before you try again.")]
    : cardState === "rejected" ? [note ? "You said not now:" : "You said not now, so nothing was changed."]
    : cardState === "pending" ? [`This proposal expired. Ask ${who} again to have it prepared anew.`]
    : ["The request ended or the proposal expired; nothing was changed by it."],
  );

  // The API sends a console path relative to /admin ("/hosts/8"); a single leading slash only.
  const path = $derived.by(() => {
    const raw = preview.target?.href;
    if (!raw || !/^\/[A-Za-z0-9]/.test(raw)) return null;
    return raw.startsWith("/admin/") ? raw.slice("/admin".length) : raw;
  });
</script>

<section bind:this={section} id={domId} tabindex="-1" aria-label={preview.title} onfocusin={() => (focusInside = true)} onfocusout={(e) => { if (!section?.contains(e.relatedTarget as Node | null)) focusInside = false; }}
  class={cn("chatty-card min-w-0 rounded-xl text-body outline-hidden focus-visible:ring-2 focus-visible:ring-ring", settled ? "flex items-start gap-2.5 bg-muted px-4 py-3" : "bg-card p-4 shadow-panel")}>
  {#if settled}<Mark class={cn("mt-0.5 h-4 w-4 shrink-0", markTone)} aria-hidden="true" />{/if}
  <div class="min-w-0 flex-1">
    {#if settled}
      <svelte:element this={heading} class="break-words text-body font-medium">{(cardState === "applied" && summary[0]) || preview.title}</svelte:element>
      {#each receipt as line (line)}<p class="mt-0.5 break-words text-body-sm">{line}</p>{/each}
      {#if cardState === "rejected" && note}<p class="mt-0.5 break-words text-body-sm text-muted-foreground">“{note}”</p>{/if}
      <div class="mt-0.5 flex flex-wrap items-center gap-x-3 text-body-sm text-muted-foreground empty:hidden">
        {#if receiptAt && cardState !== "pending"}<p>{#if cardState === "applied"}<span>Done</span>{" · "}{/if}<time class="tabular-nums" datetime={receiptAt} title={formatDateTime(receiptAt)} aria-label={`at ${formatDateTime(receiptAt)}`}>{formatTime(receiptAt, { zone: false })}</time></p>
        {:else if cardState === "applied"}<p>Done</p>{/if}
        {#if hasChange}{@render fold(showChange, showChange ? "Hide the change" : "Show the change", () => (showChange = !showChange))}{/if}
      </div>
      {#if showChange}<div class="pb-1" transition:slide={{ duration: motionMs(180) }}>{@render change()}{@render details()}</div>{/if}
    {:else}
      <p class={cn("mb-1 flex items-center gap-1.5 text-body-sm font-medium", live && danger ? "text-destructive" : live ? "text-warning" : "text-muted-foreground")}>
        {#if live}<StatusDot state={danger ? "failed" : "attention"} />{/if}{caption}
      </p>
      <svelte:element this={heading} class="break-words text-body-lg font-semibold">{preview.title}</svelte:element>
      {@render change()}

      {#if cardState === "checking"}
        <p class="mt-3 flex items-center gap-2 text-body-sm text-muted-foreground">{@render spinner()}Checking against the current state…</p>
      {:else if cardState === "approved"}
        <p class="mt-3 flex items-center gap-2 text-body-sm text-muted-foreground">{@render spinner()}Approved. {who === "Chatty" ? who : "Iris"} is applying it…</p>
      {:else if cardState === "check_failed"}
        <p class="mt-3 text-body-sm">Chatty couldn't check this one, so nothing changed. The server didn't answer.</p>
        <div class="mt-3 flex flex-wrap gap-2">
          <Button variant="outline" class="chatty-recheck" onclick={() => onRecheck?.()}>Check again</Button>
          <Button variant="ghost" class="chatty-not-now" onclick={() => onReject?.("")}>Close</Button>
        </div>
      {:else if declining}
        <form class="mt-4 space-y-3" onsubmit={(e) => { e.preventDefault(); onReject?.(reason.trim()); }}>
          <div class="space-y-1.5">
            <label for={`${domId}-note`} class="block text-body-sm font-medium">Anything Chatty should do instead? <span class="font-normal text-muted-foreground">(optional)</span></label>
            <Input id={`${domId}-note`} bind:ref={noteInput} bind:value={reason} onkeydown={(e) => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); void back(); } }} maxlength={500} disabled={busy} placeholder="For example: only on web02" />
          </div>
          <div class="chatty-card-actions flex flex-wrap gap-2">
            <Button type="submit" variant="outline" disabled={busy}>Leave it unchanged</Button>
            <Button variant="ghost" disabled={busy} onclick={() => void back()}>Back</Button>
          </div>
        </form>
      {:else}
        {#if danger && preview.confirm_text}
          <div class="mt-4 space-y-1.5">
            <label for={`${domId}-confirm`} class="block text-body-sm">Type <span class="break-all font-mono font-medium">{preview.confirm_text}</span> to confirm</label>
            <Input id={`${domId}-confirm`} bind:value={typed} autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck={false} disabled={busy} aria-describedby={typedOk ? undefined : `${domId}-lock`} class="font-mono" />
            {#if !typedOk}<p id={`${domId}-lock`} class="sr-only">The button unlocks when the name matches.</p>{/if}
          </div>
        {/if}
        <div class="chatty-card-actions mt-4 flex flex-wrap gap-2">
          <Button variant={danger ? "destructive" : "default"} class="chatty-confirm h-auto min-h-9 max-w-full whitespace-normal text-left" disabled={busy || !typedOk} aria-describedby={typedOk ? undefined : `${domId}-lock`} onclick={() => onConfirm?.(typed.trim())}>
            {#if busy}{@render spinner()}{/if}<span class="min-w-0 break-words">{preview.confirm_label}</span>
          </Button>
          <Button variant="ghost" class="chatty-not-now" disabled={busy} onclick={() => { if (withNote) void decline(); else onReject?.(""); }}>Not now</Button>
        </div>
      {/if}
      {#if error}<p class="mt-3 text-body-sm text-destructive" role="alert">{error}</p>{/if}
      {#if live}
        <div class="-mb-1 mt-3 flex flex-wrap items-center gap-x-3 text-body-sm text-muted-foreground">
          {#if expiresAt}<p>Valid until <time class="tabular-nums" datetime={expiresAt} title={formatDateTime(expiresAt)} aria-label={formatDateTime(expiresAt)}>{formatTime(expiresAt, { zone: false })}</time></p>{/if}
          {@render fold(showDetails, "Details", () => (showDetails = !showDetails))}
        </div>
        {#if showDetails}<div transition:slide={{ duration: motionMs(180) }}>{@render details()}</div>{/if}
      {/if}
    {/if}
    {#if settled && error}<p class="mt-1.5 text-body-sm text-destructive" role="alert">{error}</p>{/if}
  </div>
</section>

{#snippet spinner()}<LoaderCircle class="h-4 w-4 shrink-0 animate-spin motion-reduce:animate-none" aria-hidden="true" />{/snippet}

{#snippet fold(open: boolean, label: string, onclick: () => void)}
  <button type="button" class="-ml-1.5 inline-flex min-h-7 items-center gap-1 rounded-md px-1.5 text-body-sm text-muted-foreground outline-hidden transition-colors hover:bg-secondary hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring" aria-expanded={open} {onclick}>{label}<ChevronDown class={cn("h-3.5 w-3.5 shrink-0 transition-transform duration-200", open && "rotate-180")} aria-hidden="true" /></button>
{/snippet}

{#snippet change()}
  <dl class="chatty-change mt-3 grid min-w-0 gap-x-4 gap-y-2 text-body empty:hidden">
    {#if preview.target}
      <dt>{preview.target.label}</dt>
      <dd>{#if path}<a class="link break-all" href={resolve(path.slice(1))} aria-label={`Open ${preview.target.label.toLowerCase()} ${preview.target.name}`} onclick={(e) => { if (path) onNavigate?.(e, path); }}>{preview.target.name}</a>{:else}<span class="break-all">{preview.target.name}</span>{/if}</dd>
    {/if}
    {#each preview.changes as item (item.field)}
      <dt>{item.label}</dt>
      <dd class="flex flex-wrap items-center gap-x-2">
        <span class="min-w-0 break-words text-muted-foreground"><span class="sr-only">from </span>{item.before || "none"}</span>
        <ArrowRight class="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
        <span class="min-w-0 break-words font-medium"><span class="sr-only">to </span>{item.after || "none"}</span>
      </dd>
    {/each}
    {#if preview.consequences.length}
      <dt>What happens</dt>
      <dd class="space-y-1">{#each preview.consequences as line (line)}<p class="break-words">{line}</p>{/each}</dd>
    {/if}
  </dl>
{/snippet}

{#snippet details()}
  <div class="space-y-2 pt-2 text-body-sm">
    <p class="text-muted-foreground">{footnote}</p>
    {#if technicalText}<ReadonlyCodeBlock value={technicalText} label="Request and changed fields" rows={3} wrap />{/if}
  </div>
{/snippet}

<style>
  .chatty-card { container-type: inline-size; }
  .chatty-change { grid-template-columns: max-content minmax(0, 1fr); }
  .chatty-change dt { color: hsl(var(--muted-foreground)); }
  /* Label above value once both side by side leave no room (a phone, large text). */
  @container (max-width: 18rem) {
    .chatty-change { grid-template-columns: minmax(0, 1fr); row-gap: 0; }
    .chatty-change dd { padding-bottom: .5rem; }
  }
</style>
