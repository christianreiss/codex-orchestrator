<script lang="ts" generics="T extends string">
  /**
   * A labelled row with a small segmented choice (Fleet default / Always / Never): a setting a host
   * may take from the fleet or pin either way. Naming the fleet's current value in the first label
   * says what "follow the fleet" means today.
   */
  type Props = {
    label: string;
    note: string;
    value: T;
    options: ReadonlyArray<{ id: T; label: string }>;
    disabled?: boolean;
    onselect: (value: T) => void | Promise<void>;
  };
  let { label, note, value, options, disabled = false, onselect }: Props = $props();
</script>

<div class="flex flex-wrap items-center justify-between gap-2 border-b py-2.5">
  <span>
    <span class="block text-body">{label}</span>
    <span class="block text-body-sm text-muted-foreground">{note}</span>
  </span>
  <div class="inline-flex overflow-hidden rounded-md border border-input" role="group" aria-label={label}>
    {#each options as option (option.id)}
      <button
        type="button"
        class="px-2.5 py-1.5 text-body-sm transition-colors hover:bg-accent {value === option.id ? 'bg-foreground text-background hover:bg-foreground' : 'bg-background'}"
        {disabled}
        aria-pressed={value === option.id}
        onclick={() => { if (option.id !== value) void onselect(option.id); }}
      >{option.label}</button>
    {/each}
  </div>
</div>
