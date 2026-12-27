<script lang="ts">
  /** Which reports to show: open, done or all as segments, everything rarer behind one Filter button (on a phone, all of it). */
  import { MediaQuery } from "svelte/reactivity";
  import { FilterMenu, SegmentedControl } from "#lib/components/page/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import { feedbackPriorities, feedbackStatuses, feedbackTypes } from "#lib/api/feedback.ts";
  import { CHECK_LABEL, DEFAULT_VIEW, PUBLICATION_LABEL, REPORT_VIEWS, STATUS_LABEL, VERSION_LABEL, sentence, type ReportFilterValues } from "./report-model";

  type Props = {
    values: ReportFilterValues;
    /** How many reports are open; null while it is not known. */
    open: number | null;
    /** Reports are checked against GitHub, so their check states can be asked for. */
    github: boolean;
    onClear: () => void;
  };
  let { values = $bindable(), open, github, onClear }: Props = $props();
  const phone = new MediaQuery("max-width: 639px");
  const views = $derived(REPORT_VIEWS.map((view) => ({ ...view, amount: view.value === DEFAULT_VIEW ? open : undefined })));
  const single = $derived((feedbackStatuses as readonly string[]).includes(values.status));
  const rare = $derived([values.type, values.priority, values.component, values.version, values.review, values.delivery].filter(Boolean).length);
  const active = $derived(rare + (single || (phone.current && values.status !== DEFAULT_VIEW) ? 1 : 0));
  const showGithub = $derived(github || Boolean(values.version || values.review || values.delivery));
  const plain = (options: readonly string[]) => options.map((value) => ({ value, label: sentence(value) }));
  const named = (labels: Record<string, string>) => Object.entries(labels).map(([value, label]) => ({ value, label }));
</script>

{#snippet choice(label: string, key: keyof ReportFilterValues, any: string, options: { value: string; label: string }[])}
  <div>
    <p class="section-label mb-1.5">{label}</p>
    <SimpleSelect class="w-full" aria-label={label} bind:value={() => values[key], (next) => (values[key] = next)} options={[{ value: "", label: any }, ...options]} />
  </div>
{/snippet}

{#if !phone.current}<SegmentedControl label="Show reports" options={views} value={values.status} onChange={(status) => (values.status = status)} />{/if}
<FilterMenu {active} {onClear}>
  <div>
    <p class="section-label mb-1.5">Status</p>
    <SimpleSelect class="w-full" aria-label="Status" bind:value={values.status} options={[...REPORT_VIEWS, ...feedbackStatuses.map((value) => ({ value, label: value === "open" ? "Not started" : STATUS_LABEL[value] }))]} />
  </div>
  <div class="grid grid-cols-2 gap-3">
    {@render choice("Type", "type", "Any type", plain(feedbackTypes))}
    {@render choice("Priority", "priority", "Any priority", plain([...feedbackPriorities].reverse()))}
  </div>
  <div>
    <p class="section-label mb-1.5">Component</p>
    <Input aria-label="Component" placeholder="wrapper, mcp, webui…" bind:value={values.component} />
  </div>
  {#if showGithub}
    {@render choice("Publication", "delivery", "Any", named(PUBLICATION_LABEL))}
    <div class="grid grid-cols-2 gap-3">
      {@render choice("Reported version", "version", "Any version", named(VERSION_LABEL))}
      {@render choice("Check result", "review", "Any result", named(CHECK_LABEL))}
    </div>
  {/if}
</FilterMenu>
