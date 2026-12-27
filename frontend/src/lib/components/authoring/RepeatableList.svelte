<script lang="ts">
  /** A list of single lines, such as permission rules: one field each, with its own remove. */
  import { IconAction } from "#lib/components/page/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import Plus from "@lucide/svelte/icons/plus";
  import Trash2 from "@lucide/svelte/icons/trash-2";

  type Props = {
    items: string[];
    /** Name of one entry; each input is named "<label> <number>". */
    label?: string;
    /** Visible caption above the entries, for callers without their own heading. */
    heading?: string;
    /** Id of the caller's visible heading for the whole list. */
    labelledby?: string;
    placeholder?: string;
    addLabel?: string;
    disabled?: boolean;
    onItemsChange?: (items: string[]) => void;
  };
  let {
    items = $bindable([]),
    label = "Item",
    heading,
    labelledby,
    placeholder = "",
    addLabel = "Add",
    disabled = false,
    onItemsChange,
  }: Props = $props();
  const headingId = $props.id();
  const groupLabel = $derived(labelledby ?? (heading ? headingId : undefined));

  function set(next: string[]) {
    items = next;
    onItemsChange?.(next);
  }
  function update(index: number, value: string) {
    set(items.map((item, i) => (i === index ? value : item)));
  }
  function remove(index: number) {
    set(items.filter((_, i) => i !== index));
  }
  function add() {
    set([...items, ""]);
  }
</script>

<div class="space-y-2" role={groupLabel ? "group" : undefined} aria-labelledby={groupLabel}>
  {#if heading}<p id={headingId} class="text-body-sm font-medium">{heading}</p>{/if}
  {#each items as item, i (i)}
    <div class="flex items-center gap-1">
      <Input class="font-mono text-body-sm" value={item} {placeholder} aria-label={`${label} ${i + 1}`} {disabled} autocomplete="off" spellcheck={false} oninput={(e) => update(i, e.currentTarget.value)} />
      <IconAction size="sm" side="left" label={`Remove ${label.toLowerCase()} ${i + 1}`} {disabled} onclick={() => remove(i)}><Trash2 aria-hidden="true" /></IconAction>
    </div>
  {/each}
  <Button type="button" variant="ghost" size="sm" class="-ml-2.5 text-muted-foreground" {disabled} onclick={add}><Plus class="h-4 w-4" aria-hidden="true" />{addLabel}</Button>
</div>
