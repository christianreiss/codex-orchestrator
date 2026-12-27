<script lang="ts" generics="T extends string">
  /** One question of a `FilterMenu`: a small heading and its choices, one of them (`value` a string) or several (`value` a list). */
  import { Checkbox } from "#lib/components/ui/checkbox/index.ts";
  import * as RadioGroup from "#lib/components/ui/radio-group/index.ts";
  import { cn } from "#lib/utils/cn.ts";

  type Option = { value: T; label: string; hint?: string; amount?: number };
  type Props = { label: string; options: readonly Option[]; value: T | readonly T[]; onChange: (value: T) => void; class?: string };
  let { label, options, value, onChange, class: className }: Props = $props();
  const uid = $props.id();
  const several = $derived(Array.isArray(value));
  const chosen = (option: T) => (Array.isArray(value) ? value.includes(option) : value === option);
  const ROW = "-mx-2 flex min-h-8 cursor-pointer items-center gap-2.5 rounded-md px-2 text-body transition-colors hover:bg-muted pointer-coarse:min-h-11";
</script>

{#snippet words(option: Option)}
  <span class="min-w-0 flex-1">{option.label}</span>
  {#if option.amount !== undefined}<span class="text-body-sm tabular-nums text-muted-foreground">{option.amount}</span>{:else if option.hint}<span class="text-caption text-muted-foreground">{option.hint}</span>{/if}
{/snippet}

<div class={className} role={several ? "group" : undefined} aria-labelledby={several ? `${uid}-label` : undefined}>
  <p id="{uid}-label" class="section-label mb-1">{label}</p>
  {#if several}
    {#each options as option (option.value)}
      <label class={ROW} for="{uid}-{option.value}"><Checkbox id="{uid}-{option.value}" checked={chosen(option.value)} onCheckedChange={() => onChange(option.value)} aria-label={option.label} />{@render words(option)}</label>
    {/each}
  {:else}
    <RadioGroup.Root class="gap-0" value={value as string} onValueChange={(next) => onChange(next as T)} aria-labelledby="{uid}-label">
      {#each options as option (option.value)}
        <label class={cn(ROW)} for="{uid}-{option.value}"><RadioGroup.Item id="{uid}-{option.value}" value={option.value} aria-label={option.label} />{@render words(option)}</label>
      {/each}
    </RadioGroup.Root>
  {/if}
</div>
