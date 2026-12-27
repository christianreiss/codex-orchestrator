<script lang="ts">
  /** Persistent fallback for actions whose toast disappears. No request payload is retained. */
  import { onMount, tick } from "svelte";
  import { useQueryClient } from "@tanstack/svelte-query";
  import { ApiError } from "#lib/api/client.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  let { modal = false }: { modal?: boolean } = $props();
  const client = useQueryClient();
  let failures = $state<Array<{ id: number; message: string; uncertain: boolean }>>([]);
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const openDialogs = () => [...document.querySelectorAll('[role="dialog"][data-state="open"]')];
  /** The task says it itself, which is better than this general notice. */
  function toldInPlace(message: string): boolean {
    const root = modal ? openDialogs().at(-1) : document.querySelector("main");
    return [...(root?.querySelectorAll('[role="alert"]') ?? [])].some((node) =>
      !node.closest('[data-mutation-fallback], [data-sonner-toast]') && (modal || node.textContent?.includes(message)));
  }
  onMount(() => client.getMutationCache().subscribe(async (event) => {
    if (event.type !== "updated") return;
    const { mutation } = event;
    if (mutation.meta?.inlineError === true) return;
    if (event.action.type === "success" || event.action.type === "pending") {
      failures = failures.filter((failure) => failure.id !== mutation.mutationId);
    } else if (event.action.type === "error") {
      const error = mutation.state.error;
      const message = error instanceof Error ? error.message : "The action failed.";
      await tick();
      // A quick "Try again" clears the row's own error before the second look, so look once at once.
      await pause(0);
      if (!modal && toldInPlace(message)) return;
      // Query observers batch notifications; wait for the task-specific error to render.
      await pause(80);
      if (mutation.state.status !== "error") return;
      // Only the active modal owns fallback feedback while open; the inert page must not duplicate it.
      if (!modal && openDialogs().length) return;
      if (toldInPlace(message)) return;
      failures = [...failures.filter((failure) => failure.id !== mutation.mutationId), {
        id: mutation.mutationId,
        message,
        uncertain: !(error instanceof ApiError && error.status >= 400 && error.status < 500),
      }];
    }
  }));
</script>
{#each failures as failure (failure.id)}
  <div data-mutation-fallback role="alert" class="flex min-w-0 flex-wrap items-start gap-3 rounded-lg bg-destructive-muted px-4 py-3 text-body text-destructive-muted-foreground">
    <div class="min-w-0 flex-1 [overflow-wrap:anywhere]">
      <p class="font-medium">{failure.message}</p>
      {#if failure.uncertain}<p class="text-body-sm">Outcome not confirmed. Check the current state before you try again.</p>{/if}
    </div>
    <Button variant="outline" size="sm" onclick={() => failures = failures.filter((item) => item.id !== failure.id)}>Dismiss error</Button>
  </div>
{/each}
