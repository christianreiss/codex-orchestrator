<script lang="ts" module>
  import type { Component } from "svelte";
  import FolderKanban from "@lucide/svelte/icons/folder-kanban";
  import Globe from "@lucide/svelte/icons/globe";
  import Server from "@lucide/svelte/icons/server";
  import type { MemoryGraphNode, MemoryScope } from "#lib/api/memories.ts";

  export const SCOPE_ICON: Record<MemoryScope, Component> = { shared: Globe, project: FolderKanban, host: Server };
</script>

<script lang="ts">
  /** Who finds a memory: the whole fleet, one project or one host. */
  import { cn } from "#lib/utils/cn.ts";
  import { memoryReach } from "./atlas-types";

  let { memory, class: className }: { memory: Pick<MemoryGraphNode, "scope" | "host" | "project_slug">; class?: string } = $props();
  const Icon = $derived(SCOPE_ICON[memory.scope ?? "shared"]);
</script>

<span class={cn("inline-flex min-w-0 max-w-full items-center gap-1.5", className)}><Icon class="h-3.5 w-3.5 shrink-0" aria-hidden="true" /><span class="truncate">{memoryReach(memory)}</span></span>
