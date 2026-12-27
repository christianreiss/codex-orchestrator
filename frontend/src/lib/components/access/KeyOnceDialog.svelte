<script lang="ts">
  /**
   * A new key, shown this one time: the key, its copy button and whatever else its user needs. A click
   * beside the dialog does not close it, because nothing brings the key back.
   */
  import type { Snippet } from "svelte";
  import * as Dialog from "#lib/components/ui/dialog/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { CopyButton } from "#lib/components/ui/copy-button/index.ts";

  type Props = {
    open: boolean;
    title: string;
    description: string;
    value: string;
    testId: string;
    doneLabel?: string;
    onClose: () => void;
    /** The dialog has left the screen: the caller forgets the key now, not while it still fades. */
    onClosed: () => void;
    children?: Snippet;
  };
  let { open, title, description, value, testId, doneLabel = "Done", onClose, onClosed, children }: Props = $props();
</script>

<Dialog.Root bind:open={() => open, (next) => { if (!next) onClose(); }} onOpenChangeComplete={(next) => { if (!next) onClosed(); }}>
  <Dialog.Content size="lg" interactOutsideBehavior="ignore">
    <Dialog.Header>
      <Dialog.Title class="pr-8 [overflow-wrap:anywhere]">{title}</Dialog.Title>
      <Dialog.Description>{description}</Dialog.Description>
    </Dialog.Header>
    <div class="flex min-w-0 items-center gap-3 rounded-lg bg-muted py-3 pl-4 pr-3 max-sm:flex-col max-sm:items-stretch">
      <code class="min-w-0 flex-1 break-all font-mono text-body-sm" data-testid={testId}>{value}</code>
      <CopyButton {value} label="Copy key" copiedLabel="Copied" variant="default" class="shrink-0" toastMessage="Key copied" />
    </div>
    {@render children?.()}
    <Dialog.Footer class="sticky -bottom-5 z-10 -mx-5 -mb-5 border-t bg-popover px-5 py-3.5 sm:-bottom-6 sm:-mx-6 sm:-mb-6 sm:px-6"><Button variant="outline" onclick={onClose}>{doneLabel}</Button></Dialog.Footer>
  </Dialog.Content>
</Dialog.Root>
