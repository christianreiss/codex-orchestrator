<script lang="ts">
  /**
   * The editor a settings row opens: its fields, then Save, Undo and where the draft stands. The save
   * button names what it stores. A value somebody else changed meanwhile keeps the draft and says so.
   */
  import type { Snippet } from "svelte";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { focusInvalid } from "#lib/utils/first-focus.ts";
  import SaveState from "./SaveState.svelte";

  type Props = {
    onSave: () => void;
    onReset: () => void;
    dirty: boolean;
    valid?: boolean;
    disabled?: boolean;
    pending?: boolean;
    saved?: boolean;
    error?: unknown;
    /** The stored value changed while this draft was open. */
    conflict?: boolean;
    saveLabel?: string;
    savedLabel?: string;
    resetLabel?: string;
    /** More buttons after Undo. */
    more?: Snippet;
    children: Snippet;
    label?: string;
  };
  let { onSave, onReset, dirty, valid = true, disabled = false, pending = false, saved = false, error = null, conflict = false, saveLabel = "Save", savedLabel, resetLabel = "Undo changes", more, children, label }: Props = $props();
</script>

<form class="space-y-4" novalidate aria-label={label} onsubmit={(event) => { event.preventDefault(); if (dirty && valid && !disabled && !pending && !conflict) onSave(); void focusInvalid(event.currentTarget); }}>
  {@render children()}
  {#if conflict}<p role="alert" class="rounded-lg bg-warning-muted px-4 py-3 text-body-sm text-warning-muted-foreground">Saved values changed elsewhere. Your draft is kept; undo it to load the current values.</p>{/if}
  <div class="flex flex-wrap items-center gap-2">
    <Button type="submit" size="sm" disabled={disabled || pending || !dirty || !valid || conflict}>{saveLabel}</Button>
    <Button type="button" variant="ghost" size="sm" disabled={pending || !dirty} onclick={onReset}>{resetLabel}</Button>
    {@render more?.()}
    {#if !error}<SaveState {pending} {dirty} {saved} {savedLabel} />{/if}
  </div>
  {#if error}<SaveState {error} />{/if}
</form>
