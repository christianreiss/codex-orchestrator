<script lang="ts">
  /** One value to enter somewhere else: what it is called there, the value, and the icon that copies it. A copy that fails says so right here. */
  import { toast } from "svelte-sonner";
  import Check from "@lucide/svelte/icons/check";
  import Copy from "@lucide/svelte/icons/copy";
  import { IconAction } from "#lib/components/page/index.ts";
  import { cn } from "#lib/utils/cn.ts";

  let { label, value, hideLabel = false, class: className }: { label: string; value: string; /** The words around it already say what it is; the icon keeps the name. */ hideLabel?: boolean; class?: string } = $props();
  let result = $state<"" | "copied" | "failed">("");

  async function copy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(value);
      result = "copied";
      toast.success(`${label} copied`);
      setTimeout(() => { if (result === "copied") result = ""; }, 2000);
    } catch {
      result = "failed";
    }
  }
</script>

<div class={cn("flex min-w-0 items-center gap-3 py-2", className)}>
  <div class="min-w-0 flex-1">
    {#if !hideLabel}<p class="text-body-sm text-muted-foreground">{label}</p>{/if}
    <code class="block select-all font-mono text-body-sm [overflow-wrap:anywhere]">{value}</code>
    {#if result === "failed"}<p class="text-body-sm text-destructive" role="alert">Copy failed. Select the value and copy it.</p>{/if}
  </div>
  <IconAction label="Copy {label}" onclick={() => void copy()} class="-mr-2 shrink-0">{#if result === "copied"}<Check class="text-success" aria-hidden="true" />{:else}<Copy aria-hidden="true" />{/if}</IconAction>
</div>
