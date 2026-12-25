<script lang="ts">
  /** Read-only look at one stored version before deciding to restore it. */
  import { authStore } from "#lib/stores/auth.ts";
  import { relativeTime, formatBytes } from "#lib/utils/format.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  import * as Dialog from "#lib/components/ui/dialog/index.ts";
  import type { RulesHistoryState } from "./rules-history.svelte";

  let { history }: { history: RulesHistoryState } = $props();
  const version = $derived(history.viewingVersion);
  const canManage = $derived($authStore.can("content.manage"));
</script>

<Dialog.Root open={!!version} onOpenChange={(open) => { if (!open) history.closeVersion(); }}>
  <Dialog.Content size="wide">
    <Dialog.Header>
      <Dialog.Title>Version #{version?.id}</Dialog.Title>
      <Dialog.Description>
        Read-only preview. "Make current" restores this version as the new active document, and hosts get it on their next sync{history.serverMode === "locked" ? ": serving switches from Locked to Latest." : "."}
      </Dialog.Description>
    </Dialog.Header>
    <div class="space-y-2">
      <div class="flex flex-wrap items-center gap-2 text-body-sm text-muted-foreground">
        <span>{version?.updated_at ? relativeTime(version.updated_at) : ""}</span>
        <span>·</span>
        <span>{formatBytes(version?.size_bytes ?? 0)}</span>
        {#if version?.sha256}
          <span>·</span>
          <details class="inline"><summary class="inline cursor-pointer pointer-coarse:inline-flex pointer-coarse:min-h-11 pointer-coarse:min-w-11 pointer-coarse:items-center">Details</summary> <span class="break-all font-mono">sha256: {version.sha256}</span></details>
        {/if}
      </div>
      <Textarea aria-label="Version preview" class="min-h-[50vh] font-mono text-caption" readonly value={version?.content ?? ""} />
    </div>
    <Dialog.Footer>
      <Button variant="outline" onclick={() => history.closeVersion()}>Close</Button>
      <Button onclick={() => history.makeVersionCurrent()} disabled={history.reverting || !canManage} title={canManage ? undefined : "Needs content.manage"}>Make current</Button>
    </Dialog.Footer>
  </Dialog.Content>
</Dialog.Root>
