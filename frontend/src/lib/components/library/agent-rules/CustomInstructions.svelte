<script lang="ts">
  /** The operator's own words for every agent, linked to their block in the document; a long text gets a large field. */
  import Maximize2 from "@lucide/svelte/icons/maximize-2";
  import { IconAction } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import * as Dialog from "#lib/components/ui/dialog/index.ts";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  import { cn } from "#lib/utils/cn.ts";
  import type { RulesDocState } from "./rules-doc.svelte";
  import type { RulesPreviewState } from "./rules-preview.svelte";

  let { doc, preview, readonly = false }: { doc: RulesDocState; preview: RulesPreviewState; readonly?: boolean } = $props();
  let large = $state(false);
</script>

<div role="group" aria-label="Custom instructions" class={cn("-mx-2 rounded-md px-2 pb-2 transition-colors duration-operator", preview.linked("custom_instructions") && "bg-accent")} {...preview.pointing({ kind: "custom" })}>
  <div class="mb-1.5 flex min-h-8 items-center justify-between gap-2">
    <label for="agents-custom-instructions" class="text-h3">Custom instructions</label>
    <IconAction label="Write in a larger field" size="sm" class="-mr-1.5" onclick={() => (large = true)}><Maximize2 /></IconAction>
  </div>
  <Textarea id="agents-custom-instructions" class="field-sizing-content max-h-48 min-h-20 resize-none text-body" placeholder="What every agent should know or do" spellcheck="false" {readonly} bind:value={doc.customInstructions} />
</div>

<Dialog.Root bind:open={large}>
  <Dialog.Content size="wide">
    <Dialog.Header><Dialog.Title>Custom instructions</Dialog.Title><Dialog.Description>Markdown, for every agent on every host.</Dialog.Description></Dialog.Header>
    <Textarea aria-label="Custom instructions, large" class="h-[60dvh] resize-none font-mono text-body-sm" spellcheck="false" {readonly} bind:value={doc.customInstructions} />
    <Dialog.Footer><Button onclick={() => (large = false)}>Done</Button></Dialog.Footer>
  </Dialog.Content>
</Dialog.Root>
