<script lang="ts">
  /**
   * What goes into the document: a switch per part. Pointing at a part lights up its text and its name
   * leads there; a part that is out says what it would add.
   */
  import { slide } from "svelte/transition";
  import type { AgentPolicyModuleId } from "#lib/api/types.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { Switch } from "#lib/components/ui/switch/index.ts";
  import { cn } from "#lib/utils/cn.ts";
  import { motionMs } from "#lib/utils/motion.ts";
  import type { RulesDocState } from "./rules-doc.svelte";
  import type { RulesPreviewState } from "./rules-preview.svelte";

  let { doc, preview, readonly = false, onShow }: { doc: RulesDocState; preview: RulesPreviewState; readonly?: boolean; onShow: (key: string) => void } = $props();
  const uid = $props.id();

  const catalog = $derived(doc.data?.builder_catalog);
  const required = $derived(catalog?.required ?? []);
  const off = $derived(doc.generationMode === "off");

  function toggle(id: string, on: boolean) {
    doc.setModule(id, on);
    preview.revealNext = on ? `module:${id}` : null;
  }
</script>

<section aria-labelledby="{uid}-title">
  <h2 id="{uid}-title" class="text-h3">What goes in</h2>
  {#if off}
    <div class="mt-1 flex flex-wrap items-center gap-x-3 gap-y-2">
      <p class="min-w-0 flex-1 basis-40 text-body-sm text-muted-foreground">Off for the whole fleet. Your choice is kept.</p>
      <Button size="sm" variant="outline" class="shrink-0" disabled={readonly || doc.modePending} onclick={() => doc.setGenerationMode("managed")}>Turn on</Button>
    </div>
  {:else if required.length}
    <p class="mt-1 text-body-sm text-muted-foreground">
      Always: {#each required as item, index (item.id)}<a href="#policy-{item.id}" class={cn("rounded-sm outline-hidden transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring", preview.linked(`policy:${item.id}`) && "text-foreground")} {...preview.pointing({ kind: "policy", id: item.id })} onclick={(event) => { event.preventDefault(); onShow(`policy:${item.id}`); }}>{item.label}</a>{index < required.length - 1 ? ", " : ""}{/each}
    </p>
  {/if}

  <div class="mt-3">
    {#each catalog?.modules ?? [] as item (item.id)}
      {@const on = doc.enabledModules.includes(item.id as AgentPolicyModuleId)}
      <div
        role="group"
        aria-label={item.label}
        data-linked={preview.linked(`module:${item.id}`) ? "" : undefined}
        class="-mx-2 rounded-md px-2 transition-colors duration-operator hover:bg-muted data-linked:bg-accent"
        {...preview.pointing({ kind: "module", id: item.id })}
      >
        <div class="flex min-h-9 items-center gap-3 pointer-coarse:min-h-11">
          {#if on && !off}
            <button type="button" class="min-w-0 flex-1 truncate rounded-sm py-1.5 text-left text-body outline-hidden focus-visible:ring-2 focus-visible:ring-ring" onclick={() => onShow(`module:${item.id}`)}>{item.label}</button>
          {:else}
            <span class="min-w-0 flex-1 truncate text-body text-muted-foreground">{item.label}</span>
          {/if}
          <Switch checked={on} disabled={off || readonly} aria-label={item.label} aria-describedby={on || off ? undefined : `${uid}-${item.id}`} onCheckedChange={(next) => toggle(item.id, Boolean(next))} />
        </div>
        {#if !on && !off}<p id="{uid}-{item.id}" class="pb-2 pr-12 text-body-sm text-muted-foreground" transition:slide={{ duration: motionMs(150) }}>{item.description}</p>{/if}
      </div>
    {/each}
  </div>
</section>
