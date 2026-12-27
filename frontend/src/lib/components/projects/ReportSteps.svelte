<script lang="ts">
  /** What to do with a project report: the likely step as a button, the other states in a menu. A step is saved at once. */
  import { createMutation, useQueryClient } from "@tanstack/svelte-query";
  import { toast } from "svelte-sonner";
  import Ellipsis from "@lucide/svelte/icons/ellipsis";
  import { Button } from "#lib/components/ui/button/index.ts";
  import * as DropdownMenu from "#lib/components/ui/dropdown-menu/index.ts";
  import { fetchFeedback, projectKeys, updateFeedback } from "#lib/api/projects.ts";
  import type { ProjectFeedback, ProjectFeedbackStatus } from "#lib/api/types.ts";
  import { statusOf } from "./project-reports.ts";

  type Props = { slug: string; entry: ProjectFeedback };
  let { slug, entry }: Props = $props();

  const STEP: Record<ProjectFeedbackStatus, string> = { resolved: "Resolve", acknowledged: "Acknowledge", dismissed: "Dismiss", open: "Reopen" };
  const status = $derived(statusOf(entry));
  const done = $derived(status === "resolved" || status === "dismissed");
  const second = $derived<ProjectFeedbackStatus | null>(status === "open" ? "acknowledged" : done ? "open" : null);
  const rest = $derived((Object.keys(STEP) as ProjectFeedbackStatus[]).filter((next) => next !== status && next !== second && (done || next !== "resolved")));

  const qc = useQueryClient();
  type List = Awaited<ReturnType<typeof fetchFeedback>>;
  // Shown at once and taken back when the server refuses.
  const move = createMutation(() => ({
    meta: { inlineError: true },
    mutationFn: ({ id, next }: { id: number; next: ProjectFeedbackStatus }) => updateFeedback(slug, id, { status: next }),
    onMutate: async ({ id, next }) => {
      const queryKey = projectKeys.feedback(slug);
      await qc.cancelQueries({ queryKey });
      const previous = qc.getQueryData<List>(queryKey);
      qc.setQueryData<List>(queryKey, (list) => list && { ...list, feedback: list.feedback.map((row) => (row.id === id ? { ...row, status: next } : row)) });
      return { previous };
    },
    onError: (error: Error, _sent, context) => {
      if (context?.previous) qc.setQueryData(projectKeys.feedback(slug), context.previous);
      toast.error(error.message);
    },
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: projectKeys.feedback(slug) });
      void qc.invalidateQueries({ queryKey: projectKeys.detail(slug) });
    },
  }));
  const go = (next: ProjectFeedbackStatus) => { if (!move.isPending) move.mutate({ id: entry.id, next }); };
</script>

{#if move.isError && move.variables?.id === entry.id}<p role="alert" class="basis-full text-body-sm text-destructive">Not saved: {move.error.message}</p>{/if}
<DropdownMenu.Root>
  <DropdownMenu.Trigger>
    {#snippet child({ props })}<Button {...props} variant="ghost" size="icon" class="mr-auto -ml-2" aria-label="More steps" title="More steps"><Ellipsis class="h-4 w-4" aria-hidden="true" /></Button>{/snippet}
  </DropdownMenu.Trigger>
  <DropdownMenu.Content align="start" class="w-44">
    {#each rest as next (next)}<DropdownMenu.Item onclick={() => go(next)}>{STEP[next]}</DropdownMenu.Item>{/each}
  </DropdownMenu.Content>
</DropdownMenu.Root>
{#if second}<Button variant="outline" aria-disabled={move.isPending || undefined} onclick={() => go(second)}>{STEP[second]}</Button>{/if}
{#if !done}<Button aria-disabled={move.isPending || undefined} onclick={() => go("resolved")}>{STEP.resolved}</Button>{/if}
