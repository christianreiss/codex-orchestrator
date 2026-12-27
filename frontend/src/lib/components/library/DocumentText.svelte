<script lang="ts" module>
  export type TextView = "write" | "read" | "split";
</script>

<script lang="ts">
  /**
   * The text of a Library document: written in the monospace face, read as it renders, or both side by
   * side. What stands in its head (frontmatter) is shown above the rendered text, as the file has it.
   */
  import { untrack, type Snippet } from "svelte";
  import RenderedMarkdown from "#lib/components/authoring/RenderedMarkdown.svelte";
  import { SegmentedControl } from "#lib/components/page/index.ts";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  import { cn } from "#lib/utils/cn.ts";
  import { isBlank } from "./frontmatter";

  type Props = {
    id: string;
    /** Accessible name of the field ("Skill manifest"). */
    label: string;
    value: string;
    /** The frontmatter of the file, one `key: value` per line. */
    head?: string;
    readonly?: boolean;
    view: TextView;
    /** There is room for the text and its preview side by side. */
    wide?: boolean;
    /** Another column follows on the right, so the text keeps its distance from it. */
    beside?: boolean;
    placeholder?: string;
    /** Tools for the text, at the right end of its bar. */
    tools?: Snippet;
  };
  let { id, label, value = $bindable(), head = "", readonly = false, view = $bindable(), wide = false, beside = false, placeholder, tools }: Props = $props();

  const shown = $derived<TextView>(view === "split" && !wide ? "write" : view);
  const options = $derived([
    { value: "write" as const, label: readonly ? "Text" : "Write" },
    { value: "read" as const, label: "Preview" },
    ...(wide ? [{ value: "split" as const, label: "Side by side" }] : []),
  ]);

  // Without a caret a new document looks as if it had failed to load.
  $effect(() => {
    if (readonly || shown === "read" || !untrack(() => isBlank(value))) return;
    const field = document.getElementById(id) as HTMLTextAreaElement | null;
    field?.focus({ preventScroll: true });
    field?.setSelectionRange(field.value.length, field.value.length);
  });
</script>

<div class={cn("flex min-h-13 flex-wrap items-center gap-2 py-2", beside && "pr-6")}>
  <SegmentedControl label="Show the text" {options} value={shown} onChange={(next) => (view = next)} />
  <div class="ml-auto flex items-center">{@render tools?.()}</div>
</div>
<div class={cn("grid min-h-0 flex-1 grid-cols-1 grid-rows-[minmax(0,1fr)]", shown === "split" && "grid-cols-2 border-t")}>
  {#if shown !== "read"}
    <Textarea {id} aria-label={label} {readonly} {placeholder} spellcheck="false" autocomplete="off" class={cn("h-full min-h-0 resize-none rounded-none border-0 bg-transparent px-0 pb-12 font-mono text-body-sm leading-6 focus-visible:shadow-none focus-visible:ring-0", beside && "pr-6", shown === "split" && "border-r border-border pr-6 pt-4")} bind:value />
  {/if}
  {#if shown !== "write"}
    <!-- svelte-ignore a11y_no_noninteractive_tabindex: a pane that scrolls must be reachable by keyboard -->
    <div tabindex="0" class={cn("min-h-0 overflow-y-auto pb-12 pt-2 outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring", beside && "pr-6", shown === "split" && "pl-6 pt-4")}>
      {#if head}<pre class="mb-6 max-w-[42rem] whitespace-pre-wrap rounded-lg bg-muted px-4 py-3 font-mono text-body-sm text-muted-foreground [overflow-wrap:anywhere]">{head}</pre>{/if}
      <RenderedMarkdown source={value} class="max-w-[42rem]" />
    </div>
  {/if}
</div>
