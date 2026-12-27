<script lang="ts" generics="T extends string">
  /**
   * One of a few choices: radio rows in one list, each with the line that says what it means. Short names
   * stand two in a row (`columns`). A choice that cannot be made stays in the list and says why.
   */
  import type { Component } from "svelte";
  import EngineMark from "#lib/components/engines/EngineMark.svelte";
  import * as RadioGroup from "#lib/components/ui/radio-group/index.ts";
  import { cn } from "#lib/utils/cn.ts";

  type Choice = { value: T; label: string; description?: string; /** The logo before the label. */ engine?: string; icon?: Component; /** One or two quiet words at the right. */ aside?: string; disabled?: boolean };
  type Props = { label: string; choices: readonly Choice[]; value: T | null; onChange: (value: T) => void; disabled?: boolean; columns?: 1 | 2; describedBy?: string; class?: string };
  let { label, choices, value, onChange, disabled = false, columns = 1, describedBy, class: className }: Props = $props();
  const uid = $props.id();
</script>

<RadioGroup.Root class={cn("gap-px overflow-clip rounded-lg border bg-border", columns === 2 && "grid-cols-2", className)} value={value ?? ""} onValueChange={(next) => onChange(next as T)} {disabled} aria-label={label} aria-describedby={describedBy}>
  {#each choices as choice (choice.value)}
    {@const off = disabled || choice.disabled}
    {@const Icon = choice.icon}
    <label for="{uid}-{choice.value}" class={cn("relative flex min-h-11 min-w-0 items-start gap-3 px-3 py-2.5 transition-colors has-[:focus-visible]:bg-muted", columns === 2 && "last:odd:col-span-2", value === choice.value ? "bg-accent" : ["bg-background", !off && "hover:bg-muted"], off ? "cursor-not-allowed" : "cursor-pointer")}>
      <RadioGroup.Item id="{uid}-{choice.value}" value={choice.value} disabled={choice.disabled} class="mt-px shrink-0 after:absolute after:inset-0" aria-label={choice.label} aria-describedby={choice.description ? `${uid}-${choice.value}-means` : undefined} />
      <span class={cn("min-w-0 flex-1", choice.disabled && value !== choice.value && "text-muted-foreground")}>
        <span class="flex items-center gap-2 text-body font-medium">
          {#if choice.engine}<EngineMark engine={choice.engine} />{:else if Icon}<Icon class="h-4 w-4 shrink-0" aria-hidden="true" />{/if}
          <span class="min-w-0 [overflow-wrap:anywhere]">{choice.label}</span>
          {#if choice.aside}<span class="ml-auto shrink-0 text-body-sm font-normal text-muted-foreground">{choice.aside}</span>{/if}
        </span>
        {#if choice.description}<span id="{uid}-{choice.value}-means" class="block text-body-sm text-muted-foreground">{choice.description}</span>{/if}
      </span>
    </label>
  {/each}
</RadioGroup.Root>
