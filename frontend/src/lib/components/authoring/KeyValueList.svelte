<script lang="ts">
  /** Pairs of a name and a value, one line each. Where the place is narrow, the value stands under its name. */
  import { IconAction } from "#lib/components/page/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { cn } from "#lib/utils/cn.ts";
  import Plus from "@lucide/svelte/icons/plus";
  import Trash2 from "@lucide/svelte/icons/trash-2";

  export type KeyValueRow = { key: string; value: string };

  type Props = {
    rows: KeyValueRow[];
    /** What the two columns hold; each input is named "<label> <row number>". */
    keyLabel?: string;
    valueLabel?: string;
    keyPlaceholder?: string;
    valuePlaceholder?: string;
    addLabel?: string;
    /** Id of the caller's visible heading for the whole list. */
    labelledby?: string;
    /** Names and values are code, such as environment variables. */
    mono?: boolean;
    disabled?: boolean;
  };
  let {
    rows = $bindable([]),
    keyLabel = "Key",
    valueLabel = "Value",
    keyPlaceholder = "KEY",
    valuePlaceholder = "value",
    addLabel = "Add",
    labelledby,
    mono = false,
    disabled = false,
  }: Props = $props();
  const COLUMNS = "@md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]";
  const field = $derived(mono ? "font-mono text-body-sm" : "");

  function updateKey(index: number, key: string) {
    rows = rows.map((row, i) => (i === index ? { ...row, key } : row));
  }
  function updateValue(index: number, value: string) {
    rows = rows.map((row, i) => (i === index ? { ...row, value } : row));
  }
  function remove(index: number) {
    rows = rows.filter((_, i) => i !== index);
  }
  function add() {
    rows = [...rows, { key: "", value: "" }];
  }
</script>

<div class="@container space-y-2" role={labelledby ? "group" : undefined} aria-labelledby={labelledby}>
  {#if rows.length}
    <div class="hidden gap-2 text-caption text-muted-foreground @md:grid {COLUMNS}" aria-hidden="true"><span>{keyLabel}</span><span>{valueLabel}</span><span class="w-8 pointer-coarse:w-11"></span></div>
  {/if}
  {#each rows as row, i (i)}
    <div class="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2 @max-md:pb-2 {COLUMNS}">
      <Input class={field} value={row.key} placeholder={keyPlaceholder} aria-label={`${keyLabel} ${i + 1}`} {disabled} autocomplete="off" spellcheck={false} oninput={(e) => updateKey(i, e.currentTarget.value)} />
      <Input class={cn(field, "@max-md:col-start-1 @max-md:row-start-2")} value={row.value} placeholder={valuePlaceholder} aria-label={`${valueLabel} ${i + 1}`} {disabled} autocomplete="off" spellcheck={false} oninput={(e) => updateValue(i, e.currentTarget.value)} />
      <IconAction size="sm" side="left" label={`Remove ${row.key.trim() || `${keyLabel.toLowerCase()} ${i + 1}`}`} class="@max-md:col-start-2 @max-md:row-start-1" {disabled} onclick={() => remove(i)}><Trash2 aria-hidden="true" /></IconAction>
    </div>
  {/each}
  <Button type="button" variant="ghost" size="sm" class="-ml-2.5 text-muted-foreground" {disabled} onclick={add}><Plus class="h-4 w-4" aria-hidden="true" />{addLabel}</Button>
</div>
