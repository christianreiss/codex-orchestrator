<script lang="ts">
  /**
   * The document as one host gets it, live with every change; pointing at a passage lights up the control
   * behind it. By hand (Manual) the same place is the editor, with this reading view a click away.
   */
  import { tick } from "svelte";
  import { resolve } from "$app/paths";
  import Copy from "@lucide/svelte/icons/copy";
  import LoaderCircle from "@lucide/svelte/icons/loader-circle";
  import { toast } from "svelte-sonner";
  import RenderedMarkdown from "#lib/components/authoring/RenderedMarkdown.svelte";
  import EngineMark from "#lib/components/engines/EngineMark.svelte";
  import { IconAction, SegmentedControl, StateBlock } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import * as Select from "#lib/components/ui/select/index.ts";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  import { engineLabel, isEngine } from "#lib/constants/engines.ts";
  import { copyTextToClipboard } from "#lib/utils/clipboard.ts";
  import { cn } from "#lib/utils/cn.ts";
  import RulesFacts from "./RulesFacts.svelte";
  import type { RulesDocState } from "./rules-doc.svelte";
  import type { RulesHistoryState } from "./rules-history.svelte";
  import type { RulesPreviewState } from "./rules-preview.svelte";

  type Props = { doc: RulesDocState; preview: RulesPreviewState; history: RulesHistoryState; filled: boolean; readonly?: boolean };
  let { doc, preview, history, filled, readonly = false }: Props = $props();

  /** Not a host: only what is stored here, without what the server adds to it. */
  const STORED = "stored";
  let view = $state<"write" | "read">("write");
  let text = $state<{ reveal: (key: string) => boolean }>();

  const writing = $derived(!doc.builderMode && view === "write");
  const effective = $derived(preview.activePreviewMode === "effective");
  const heading = $derived(
    writing ? "Hand-written Markdown"
      : effective ? `Effective AGENTS.md for ${preview.previewHostFqdn ?? "this host"} · ${engineLabel(preview.previewEngine)}`
        : doc.builderMode ? "Generated canonical base" : "Stored canonical base",
  );

  export function show(key: string): void {
    text?.reveal(key);
  }
  // The text of a part that was just switched on arrives with the next render.
  $effect(() => {
    const key = preview.revealNext;
    if (!key || !preview.previewProvenance.some((entry) => entry.key === key)) return;
    void tick().then(() => { if (text?.reveal(key)) preview.revealNext = null; });
  });

  function pickHost(value: string) {
    if (value === STORED) { preview.previewMode = "canonical"; return; }
    preview.previewMode = "effective";
    preview.previewHostId = value;
  }
  async function copy() {
    if (await copyTextToClipboard(writing ? doc.content : preview.previewContent)) toast.success("Document copied");
    else toast.error("Could not copy the document");
  }
</script>

<section aria-label="Live preview" class="flex min-h-0 flex-1 flex-col">
  <h2 class="sr-only">{heading}</h2>
  <div class={cn("flex min-h-13 flex-wrap items-center gap-x-3 gap-y-1 py-2", filled && "pr-6")}>
    {#if !doc.builderMode}
      <SegmentedControl label="Show" options={[{ value: "write", label: "Write" }, { value: "read", label: "Preview" }]} value={view} onChange={(next) => (view = next)} />
    {/if}
    {#if !writing && preview.previewHosts.length}
      <div class="flex min-w-0 max-w-full flex-wrap items-center gap-1 text-body-sm text-muted-foreground max-sm:-ml-1.5">
        <span class="max-sm:sr-only">{effective ? "As it reaches" : "Only"}</span>
        <Select.Root type="single" value={effective ? preview.previewHostId : STORED} onValueChange={(value) => value && pickHost(value)}>
          <Select.Trigger aria-label="Host for rendered AGENTS preview" class="h-8 w-auto min-w-0 max-w-full gap-1 border-transparent bg-transparent px-1.5 font-medium text-foreground hover:bg-secondary"><span class="truncate">{effective ? preview.previewHostFqdn ?? "Choose a host" : "what is stored here"}</span></Select.Trigger>
          <Select.Content>
            {#each preview.previewHosts as host (host.id)}<Select.Item value={String(host.id)} label={host.fqdn} />{/each}
            <div class="my-1 h-px bg-border" aria-hidden="true"></div>
            <Select.Item value={STORED} label="Only what is stored here" />
          </Select.Content>
        </Select.Root>
        {#if effective}
          <Select.Root type="single" value={preview.previewEngine} onValueChange={(value) => { if (isEngine(value)) preview.previewEngine = value; }}>
            <Select.Trigger aria-label="Engine of the preview" class="h-8 w-auto shrink-0 gap-1 border-transparent bg-transparent px-1.5 font-medium text-foreground hover:bg-secondary"><span class="flex min-w-0 items-center gap-1.5"><EngineMark engine={preview.previewEngine} class="h-3.5 w-3.5" /><span class="truncate max-sm:sr-only">{engineLabel(preview.previewEngine)}</span></span></Select.Trigger>
            <Select.Content>
              {#each preview.previewHostEngines as engine (engine)}<Select.Item value={engine} label={engineLabel(engine)}><span class="flex items-center gap-2"><EngineMark {engine} class="h-3.5 w-3.5" />{engineLabel(engine)}</span></Select.Item>{/each}
            </Select.Content>
          </Select.Root>
        {/if}
      </div>
    {:else if !writing && !preview.hostsPending && !preview.hostsError}
      <p class="text-body-sm text-muted-foreground">Only what is stored here. <a class="link" href={resolve("hosts")}>Add a host</a> to see what reaches it.</p>
    {/if}
    <div class="ml-auto flex items-center">
      {#if preview.renderQuery.isFetching && !writing}<LoaderCircle class="mr-1 h-4 w-4 animate-spin text-muted-foreground [animation-delay:200ms]" aria-hidden="true" />{/if}
      <IconAction label={effective || writing ? "Copy document" : "Copy base"} onclick={() => void copy()}><Copy /></IconAction>
      <RulesFacts {doc} {preview} {history} />
    </div>
  </div>

  {#if preview.hostsError && !writing}
    <div class="flex flex-wrap items-center gap-x-3 gap-y-2 pb-3 text-body-sm" role="alert">
      <p class="text-destructive">Could not load the hosts, so this is only what is stored here.</p>
      <Button size="sm" variant="outline" onclick={preview.refetchHosts}>Try again</Button>
    </div>
  {:else if effective && preview.renderError && !writing}
    <p role="alert" class={cn("pb-3 text-body-sm text-destructive", filled && "pr-6")}>{preview.renderError}. This is still showing the last document that rendered; your edits are kept.</p>
  {/if}

  {#if writing}
    <div role="group" aria-label="Hand-written text" class={cn("flex min-h-0 flex-1 flex-col transition-colors duration-operator", preview.linked("legacy_document") && "bg-accent")} {...preview.pointing({ kind: "legacy" })}>
      <Textarea id="agents-document" aria-label="Hand-written Markdown document" {readonly} spellcheck="false" autocomplete="off" class={cn("rounded-none border-0 bg-transparent px-0 pb-12 font-mono text-body-sm leading-6 focus-visible:shadow-none focus-visible:ring-0", filled ? "min-h-0 flex-1 resize-none pr-6" : "field-sizing-content min-h-[60dvh] resize-none")} bind:value={doc.content} />
    </div>
  {:else if effective && !preview.previewContent && !preview.renderError}
    <div class={cn(filled && "pr-6")}><StateBlock state="loading" message="Rendering the document" rows={8} tail={false} /></div>
  {:else}
    <article aria-label={effective ? "Effective AGENTS.md preview document" : "Generated AGENTS.md base document"} class="flex min-h-0 flex-1 flex-col">
      <RenderedMarkdown
        bind:this={text}
        reading
        scrollable={filled}
        source={preview.previewContent}
        provenance={preview.previewProvenance}
        activeKeys={preview.activeKeys}
        onBlockHover={(key) => (preview.hoveredKey = key)}
        ariaLabel={effective ? "Effective AGENTS.md preview content" : "Generated AGENTS.md base content"}
        class={cn("pb-12", filled && "-ml-3 min-h-0 flex-1 pl-3 pr-6 pt-2 *:max-w-[42rem]")}
      />
    </article>
  {/if}
</section>
