<script lang="ts">
  /** One stored version to read before going back to it: store it again as the newest, or keep hosts on it. */
  import RenderedMarkdown from "#lib/components/authoring/RenderedMarkdown.svelte";
  import { SegmentedControl, Timestamp } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { CopyButton } from "#lib/components/ui/copy-button/index.ts";
  import * as Dialog from "#lib/components/ui/dialog/index.ts";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  import { formatBytes } from "#lib/utils/format.ts";
  import type { RulesHistoryState } from "./rules-history.svelte";

  let { history, dirty, readonly = false }: { history: RulesHistoryState; dirty: boolean; readonly?: boolean } = $props();
  const version = $derived(history.viewingVersion);
  const served = $derived(version?.id === history.currentVersionId);
  const busy = $derived(history.reverting || history.serving);
  let view = $state<"read" | "raw">("read");
</script>

<Dialog.Root open={!!version} onOpenChange={(open) => { if (!open) history.closeVersion(); }}>
  <Dialog.Content size="xl">
    <Dialog.Header>
      <Dialog.Title>Version #{version?.id}</Dialog.Title>
      <Dialog.Description class="flex flex-wrap items-center gap-x-1.5">
        <span>Saved <Timestamp value={version?.updated_at} />, {formatBytes(version?.size_bytes ?? 0)}</span>
        {#if version?.sha256}<span class="flex items-center">· <span class="ml-1.5 font-mono text-caption" title={version.sha256}>{version.sha256.slice(0, 12)}…</span><CopyButton value={version.sha256} aria-label="Copy checksum" variant="ghost" size="icon" class="-my-1.5 h-7 w-7" /></span>{/if}
      </Dialog.Description>
    </Dialog.Header>
    <SegmentedControl label="Show the version" options={[{ value: "read", label: "Preview" }, { value: "raw", label: "Markdown" }]} value={view} onChange={(next) => (view = next)} />
    {#if view === "read"}
      <RenderedMarkdown scrollable source={version?.content ?? ""} ariaLabel="Version preview" class="max-h-[60dvh] min-h-40 rounded-lg border px-5 py-4" />
    {:else}
      <Textarea aria-label="Version as Markdown" readonly spellcheck="false" class="field-sizing-content max-h-[60dvh] min-h-40 resize-none font-mono text-body-sm leading-6" value={version?.content ?? ""} />
    {/if}
    {#if !readonly && !(served && !history.locked)}
      <p class="text-body-sm text-muted-foreground">
        Making it current stores it as the newest version{history.locked ? ", and hosts get the latest again" : ""}.{dirty ? " Your unsaved changes are replaced." : ""}
      </p>
    {/if}
    <Dialog.Footer>
      <Button variant="outline" onclick={() => history.closeVersion()}>Close</Button>
      {#if !readonly && version}
        {#if !(served && history.locked)}<Button variant="outline" disabled={busy} onclick={() => history.lockTo(version.id)}>Lock hosts to #{version.id}</Button>{/if}
        {#if !(served && !history.locked)}<Button disabled={busy} onclick={() => history.makeVersionCurrent()}>Make current</Button>{/if}
      {/if}
    </Dialog.Footer>
  </Dialog.Content>
</Dialog.Root>
