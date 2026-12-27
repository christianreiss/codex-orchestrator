<script lang="ts">
  /**
   * The box that opens by itself when a host asks for access: who asks, and one click to answer. With a
   * single request the keyboard answers too. Everything else about access is in the Host access sheet.
   *
   * Nobody asked for this box, so a key or a click that was meant for the page must not answer it: the
   * focus starts on the box and not on a button, the answers wake up after a beat, and for an operator who
   * was writing or just pressed a key on the page the keys stay off until they turn to the box.
   */
  import { browser } from "$app/env";
  import { toast } from "svelte-sonner";
  import { Button } from "#lib/components/ui/button/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import * as Dialog from "#lib/components/ui/dialog/index.ts";
  import { ACCESS_ALLOW_MINUTES, durationWords } from "./access-decision.ts";
  import type { AccessDesk } from "./access-desk.svelte.ts";
  import AccessRequestList from "./AccessRequestList.svelte";

  type Props = { open: boolean; desk: AccessDesk; canDecide: boolean; onOpenChange?: (open: boolean) => void; onManage: () => void };
  let { open = $bindable(false), desk, canDecide, onOpenChange, onManage }: Props = $props();

  let list = $state<AccessRequestList>();
  const count = $derived(desk.open.length);
  const single = $derived(count === 1 ? desk.open[0]! : null);
  const title = $derived(count === 1 ? "A host is asking for access" : count > 1 ? `${count} hosts are asking for access` : "Access requests");

  // "Allow all" names how many it will allow and allows exactly those.
  let allIds = $state<number[]>([]);
  let allOpen = $state(false);
  async function allowAll(): Promise<void> {
    await desk.allowAll(allIds);
    allOpen = false;
  }

  const WAKE_MS = 700;
  /** A key pressed this shortly before the box opened belonged to the page, and so may the next one. */
  const TYPING_MS = 3000;
  let awake = $state(false);
  let busyKeys = $state(false);
  let lastKey = -Infinity;
  $effect(() => {
    if (open) return;
    const note = () => (lastKey = performance.now());
    window.addEventListener("keydown", note, true);
    return () => window.removeEventListener("keydown", note, true);
  });
  $effect(() => {
    if (!open) return;
    const timer = setTimeout(() => (awake = true), WAKE_MS);
    return () => {
      clearTimeout(timer);
      awake = false;
    };
  });
  /** The keys answer the one request on screen: when another takes its place, they wait for the same beat again. */
  let settled = $state<number | null>(null);
  $effect(() => {
    const id = open ? (single?.id ?? null) : null;
    if (id === null) return;
    const timer = setTimeout(() => (settled = id), WAKE_MS);
    return () => {
      clearTimeout(timer);
      settled = null;
    };
  });
  function focusBox(event: Event): void {
    // Still the element the operator was in: the focus moves here.
    busyKeys = performance.now() - lastKey < TYPING_MS || document.activeElement?.closest("input, textarea, select, [contenteditable]") != null;
    event.preventDefault();
    document.querySelector<HTMLElement>("[data-access-box]")?.focus();
  }

  // The keys work while the focus is on the box itself or on a decision (data-decision); on any other
  // control they keep that control's meaning, so the hint shows only while they are live.
  let focused = $state<HTMLElement | null>(null);
  const keysOn = (el: HTMLElement | null): "decision" | "box" | null =>
    !el ? null : el.closest("[data-decision]") ? "decision" : el.closest("input, textarea, select, button, a, [contenteditable], [role='dialog'] [role='dialog']") ? null : "box";
  const keysLive = $derived.by(() => {
    if (!single || !canDecide || !awake || settled !== single.id || desk.allowingAll) return false;
    const where = keysOn(focused);
    return where === "decision" || (where === "box" && !busyKeys);
  });
  function onKeydown(event: KeyboardEvent): void {
    if (!single || !keysLive || event.defaultPrevented || event.repeat || event.metaKey || event.ctrlKey || event.altKey) return;
    const where = keysOn(event.target as HTMLElement | null);
    if (!where) return;
    if (event.key === "Enter") {
      // On a decision Enter presses that button natively.
      if (where === "decision") return;
      event.preventDefault();
      void desk.allow(single.id);
    } else if (event.key === "d" || event.key === "D") {
      event.preventDefault();
      list?.askDeny(single);
    }
  }

  let permission = $state<NotificationPermission | "unsupported">(browser && typeof Notification !== "undefined" ? Notification.permission : "unsupported");
  async function enableNotifications(): Promise<void> {
    try {
      permission = await Notification.requestPermission();
      if (permission === "granted") toast.success("You will be notified while this tab is in the background");
    } catch { /* The browser said no. */ }
  }
</script>

{#snippet key(name: string)}<kbd class="keyboard-key">{name}</kbd>{/snippet}

<Dialog.Root bind:open onOpenChange={(value) => { open = value; onOpenChange?.(value); }}>
  <Dialog.Content size="lg" data-access-box class="outline-hidden" onkeydown={onKeydown} onOpenAutoFocus={focusBox} onpointerdown={() => (busyKeys = false)} onfocusin={(event: FocusEvent) => (focused = event.target as HTMLElement | null)}>
    <Dialog.Header>
      <Dialog.Title class="pr-8">{title}</Dialog.Title>
      <Dialog.Description>Allowing lets a host fetch the fleet's sign-ins for {durationWords(ACCESS_ALLOW_MINUTES)}.</Dialog.Description>
    </Dialog.Header>
    <div class="max-h-[65vh] overflow-y-auto"><AccessRequestList bind:this={list} {desk} {canDecide} ready={awake} /></div>
    <Dialog.Footer class="items-center">
      {#if keysLive}
        <span class="mr-auto flex items-center gap-1.5 text-body-sm text-muted-foreground pointer-coarse:hidden" data-testid="access-keys-hint">{#if focused?.closest("[data-decision='deny']")}{@render key("Enter")} deny{:else}{@render key("Enter")} allow {@render key("D")} deny{/if}</span>
      {:else if permission === "default"}
        <Button variant="ghost" size="sm" class="sm:-ml-2.5 sm:mr-auto" onclick={() => void enableNotifications()}>Notify me in the background</Button>
      {/if}
      <Button variant="ghost" size="sm" onclick={onManage}>Host access…</Button>
      {#if count > 1 || desk.allowingAll}<Button variant="outline" size="sm" disabled={!canDecide || desk.allowingAll} onclick={() => { allIds = desk.open.map((row) => row.id); allOpen = true; }}>{desk.allowingAll ? "Allowing…" : `Allow all ${count}`}</Button>{/if}
    </Dialog.Footer>
  </Dialog.Content>
</Dialog.Root>

<ConfirmDialog
  bind:open={allOpen}
  title="Allow {allIds.length} access requests?"
  description="Each of these hosts may fetch the fleet's sign-ins for {durationWords(ACCESS_ALLOW_MINUTES)}. A request that is settled before its turn is skipped."
  confirmLabel="Allow {allIds.length}"
  busyLabel="Allowing…"
  busy={desk.allowingAll}
  onConfirm={allowAll}
/>
