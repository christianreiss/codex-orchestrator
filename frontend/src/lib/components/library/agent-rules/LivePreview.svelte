<script lang="ts">
  /**
   * The live preview: the effective AGENTS.md as a host would receive it
   * (default), or only what this editor stores (canonical base). Updates as
   * any setting changes; hovering a block lights up the setting behind it.
   */
  import { resolve } from "$app/paths";
  import Eye from "@lucide/svelte/icons/eye";
  import { formatBytes } from "#lib/utils/format.ts";
  import { engineLabel } from "#lib/constants/engines.ts";
  import { Badge } from "#lib/components/ui/badge/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { CopyButton } from "#lib/components/ui/copy-button/index.ts";
  import { Label } from "#lib/components/ui/label/index.ts";
  import * as Select from "#lib/components/ui/select/index.ts";
  import { StateBlock } from "#lib/components/page/index.ts";
  import { cn } from "#lib/utils/cn.ts";
  import RenderedMarkdown from "#lib/components/authoring/RenderedMarkdown.svelte";
  import type { RulesDocState } from "./rules-doc.svelte";
  import type { RulesPreviewState } from "./rules-preview.svelte";

  let { doc, preview }: { doc: RulesDocState; preview: RulesPreviewState } = $props();

  const effective = $derived(preview.activePreviewMode === "effective");
  const query = $derived(preview.renderQuery);
  const rendered = $derived(preview.rendered);
  const tab = "h-8 rounded-md px-3 text-body-sm transition-colors disabled:cursor-not-allowed disabled:opacity-50";
</script>

<section class="min-w-0 space-y-2" aria-label="Live preview">
  <div class="flex flex-wrap items-center justify-between gap-2">
    <div class="min-w-0">
      <h2 class="text-h2">
        {effective
          ? `Effective AGENTS.md${preview.previewHostFqdn ? ` for ${preview.previewHostFqdn} · ${engineLabel(preview.previewEngine)}` : ""}`
          : doc.builderMode ? "Generated canonical base" : "Stored canonical base"}
      </h2>
      <p class="text-body-sm text-muted-foreground">
        {#if effective}
          Updates as you change any setting. Hover a setting to light up the text it produces.
        {:else}
          Only what this editor stores. The mandatory policy and host capabilities are added when served.
        {/if}
      </p>
    </div>
    <div class="flex max-w-full flex-wrap items-center gap-2">
      <div class="inline-flex max-w-full flex-wrap rounded-md border p-0.5" role="group" aria-label="Preview scope">
        <button type="button" disabled={!preview.canRenderEffective} onclick={() => (preview.previewMode = "effective")} class={cn(tab, effective ? "bg-secondary font-medium text-foreground" : "text-muted-foreground hover:text-foreground")}>
          Effective document
        </button>
        <button type="button" onclick={() => (preview.previewMode = "canonical")} class={cn(tab, !effective ? "bg-secondary font-medium text-foreground" : "text-muted-foreground hover:text-foreground")}>
          Canonical base
        </button>
      </div>
      {#if effective}
        <CopyButton value={preview.previewContent} label="Copy document" copiedLabel="Copied" size="sm" />
      {:else}
        <CopyButton value={doc.canonicalDraft} label="Copy base" copiedLabel="Copied" size="sm" />
      {/if}
    </div>
  </div>

  {#if preview.hostsPending}
    <StateBlock state="loading" message="Loading hosts" rows={1} />
  {:else if preview.hostsError}
    <StateBlock
      state="error"
      cause={preview.hostsError}
      message="The host list could not be loaded, so the host-specific feature block cannot be rendered. This shows the canonical base only."
      onRetry={preview.refetchHosts}
    />
  {:else if !preview.canRenderEffective}
    <p class="text-body-sm text-muted-foreground">
      No host is enrolled, so the host-specific feature block cannot be rendered. This shows the canonical base only; the security
      posture does not appear in it. <a class="underline underline-offset-2" href={resolve("hosts")}>Open Hosts</a>
    </p>
  {:else if effective && preview.renderError}
    <p role="alert" class="rounded-md border border-destructive/40 bg-destructive-muted px-3 py-2 text-body-sm text-destructive-muted-foreground">
      {preview.renderError} — showing the last document that rendered. Your edits are not lost; they are just not previewed.
    </p>
  {/if}

  {#if effective && preview.canRenderEffective}
    <div class="flex flex-wrap items-end gap-2">
      <div class="min-w-0 flex-1 basis-48 space-y-1.5">
        <Label for="agents-preview-host">Host</Label>
        <!-- The host is part of the query key, so switching it re-renders in place. -->
        <Select.Root type="single" value={preview.previewHostId} onValueChange={(value) => (preview.previewHostId = value ?? "")}>
          <Select.Trigger id="agents-preview-host" aria-label="Host for rendered AGENTS preview">
            <Select.Value placeholder="Choose a host">{preview.previewHostFqdn ?? "Choose a host"}</Select.Value>
          </Select.Trigger>
          <Select.Content>
            {#each preview.previewHosts as host (host.id)}
              <Select.Item value={String(host.id)} label={host.fqdn}>{host.fqdn} · #{host.id}</Select.Item>
            {/each}
          </Select.Content>
        </Select.Root>
      </div>
      <div class="min-w-0 basis-32 space-y-1.5">
        <Label for="agents-preview-engine">Engine</Label>
        <Select.Root type="single" value={preview.previewEngine} onValueChange={(value) => { if (value) preview.previewEngine = value as typeof preview.previewEngine; }}>
          <Select.Trigger id="agents-preview-engine">{engineLabel(preview.previewEngine)}</Select.Trigger>
          <Select.Content>
            {#each preview.previewHostEngines as engine (engine)}<Select.Item value={engine} label={engineLabel(engine)} />{/each}
          </Select.Content>
        </Select.Root>
      </div>
      <Button variant="outline" onclick={() => void query.refetch()} disabled={query.isFetching || !preview.previewHostId}>
        <Eye class="h-4 w-4" />
        {query.isFetching ? "Rendering…" : "Refresh"}
      </Button>
    </div>
    {#if rendered && rendered.status !== "missing"}
      <p class="flex flex-wrap items-center gap-x-2 text-body-sm text-muted-foreground">
        <span>Version #{rendered.version_id ?? "—"}</span>
        <span aria-hidden="true">·</span>
        <span>{formatBytes(rendered.size_bytes ?? 0)}</span>
        {#if rendered.sha256}
          <span aria-hidden="true">·</span>
          <details class="inline"><summary class="inline cursor-pointer pointer-coarse:inline-flex pointer-coarse:min-h-11 pointer-coarse:min-w-11 pointer-coarse:items-center">Details</summary> <span class="break-all font-mono">sha256: {rendered.sha256}</span></details>
        {/if}
      </p>
      {#if preview.renderedSections.length > 0}
        <div class="flex flex-wrap gap-1.5" aria-label="Managed feature state">
          {#each preview.renderedSections as { name, section } (name)}
            <Badge variant={section.present ? "success" : "secondary"}>{name}: {section.present ? "included" : section.reason}</Badge>
          {/each}
        </div>
      {/if}
    {/if}
  {/if}

  <article aria-label={effective ? "Effective AGENTS.md preview document" : "Generated AGENTS.md base document"}>
    <RenderedMarkdown
      source={preview.previewContent}
      provenance={preview.previewProvenance}
      activeKeys={preview.activeKeys}
      onBlockHover={(key) => (preview.hoveredKey = key)}
      ariaLabel={effective ? "Effective AGENTS.md preview content" : "Generated AGENTS.md base content"}
      class="min-h-[65vh] bg-background p-6 sm:p-8"
    />
  </article>
</section>
