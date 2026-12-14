<script lang="ts">
  /** A filter select ("All statuses", any named groups, then the options) on the shared Select. */
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import { sentence } from "./report-model";

  type Props = { label: string; value: string; options: readonly string[]; allLabel: string; groups?: readonly { value: string; label: string }[] };
  let { label, value = $bindable(), options, allLabel, groups = [] }: Props = $props();
  const items = $derived([{ value: "", label: allLabel }, ...groups, ...options.map((option) => ({ value: option, label: sentence(option) }))]);
</script>

<SimpleSelect aria-label={label} bind:value options={items} class="w-40" />
