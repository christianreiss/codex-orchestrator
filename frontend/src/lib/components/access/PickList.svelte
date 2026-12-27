<script lang="ts" generics="T extends string | number">
  /** Any number out of a list: how many are picked, all or none in one click, and a box per entry. A long list can be searched. */
  import EngineMark from "#lib/components/engines/EngineMark.svelte";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { Checkbox } from "#lib/components/ui/checkbox/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { cn } from "#lib/utils/cn.ts";

  type Item = { value: T; label: string; description?: string; /** The logo before the label. */ engine?: string };
  type Props = { label: string; hint?: string; items: readonly Item[]; picked: readonly T[]; onChange: (next: T[]) => void; /** Said instead of the list while there is nothing to pick from. */ empty?: string; columns?: 1 | 2; disabled?: boolean };
  let { label, hint, items, picked, onChange, empty = "Nothing to pick from.", columns = 2, disabled = false }: Props = $props();
  const uid = $props.id();

  const SEARCH_FROM = 16;
  let search = $state("");
  const query = $derived(search.trim().toLowerCase());
  const shown = $derived(query ? items.filter((item) => `${item.label} ${item.description ?? ""}`.toLowerCase().includes(query)) : items);
  const count = $derived(items.filter((item) => picked.includes(item.value)).length);
  const toggle = (value: T) => onChange(picked.includes(value) ? picked.filter((entry) => entry !== value) : [...picked, value]);
  /** Only what is on the list changes: a value the list does not show stays as it is. */
  const setAll = (on: boolean) => onChange([...picked.filter((value) => !items.some((item) => item.value === value)), ...(on ? items.map((item) => item.value) : [])]);
</script>

<fieldset class="min-w-0" {disabled} aria-labelledby="{uid}-label" aria-describedby={hint ? `${uid}-hint` : undefined}>
  <div class="mb-1 flex min-h-8 flex-wrap items-center gap-x-1">
    <p id="{uid}-label" class="text-body font-medium">{label}</p>
    {#if items.length}
      <span class="ml-1.5 text-body-sm tabular-nums text-muted-foreground">{count} of {items.length}</span>
      <span class="ml-auto flex">
        <Button type="button" variant="ghost" size="sm" disabled={disabled || count === items.length} aria-label="All: {label}" onclick={() => setAll(true)}>All</Button>
        <Button type="button" variant="ghost" size="sm" class="-mr-3" disabled={disabled || count === 0} aria-label="None: {label}" onclick={() => setAll(false)}>None</Button>
      </span>
    {/if}
  </div>
  {#if hint}<p id="{uid}-hint" class="-mt-1 mb-2 text-body-sm text-muted-foreground">{hint}</p>{/if}
  {#if !items.length}
    <p class="text-body-sm text-muted-foreground">{empty}</p>
  {:else}
    {#if items.length > SEARCH_FROM}<Input type="search" class="mb-1.5" placeholder="Search" aria-label="Search: {label}" bind:value={search} />{/if}
    <!-- The height ends in the middle of a row, so a longer list is seen to go on. -->
    <ul class={cn("-mx-2 grid max-h-[21.5rem] gap-x-2 overflow-y-auto", columns === 2 && "sm:grid-cols-2")}>
      {#each shown as item (item.value)}
        <li>
          <label for="{uid}-{item.value}" class="relative flex min-h-9 min-w-0 cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 text-body transition-colors hover:bg-muted has-[:disabled]:cursor-not-allowed has-[:disabled]:hover:bg-transparent pointer-coarse:min-h-11">
            <Checkbox id="{uid}-{item.value}" checked={picked.includes(item.value)} {disabled} onCheckedChange={() => toggle(item.value)} class="static after:inset-0" aria-label={item.label} />
            {#if item.engine}<EngineMark engine={item.engine} />{/if}
            <span class="min-w-0 [overflow-wrap:anywhere]">{item.label}{#if item.description}<span class="block text-body-sm text-muted-foreground">{item.description}</span>{/if}</span>
          </label>
        </li>
      {:else}
        <li class="px-2 py-1.5 text-body-sm text-muted-foreground">No match.</li>
      {/each}
    </ul>
  {/if}
</fieldset>
