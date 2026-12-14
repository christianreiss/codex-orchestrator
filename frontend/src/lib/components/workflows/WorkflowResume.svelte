<script lang="ts">
  import { createMutation, useQueryClient } from "@tanstack/svelte-query";
  import { workflowsApi, workflowRunKeys, type WorkflowRun } from "#lib/api/workflows.ts";
  import { ApiError } from "#lib/api/client.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { controlErrorText } from "./helpers.ts";
  let { run, allowed = false }: { run: WorkflowRun; allowed?: boolean } = $props();
  let reason = $state(""), pending = $state<{ fingerprint: string; id: string } | null>(null);
  const client = useQueryClient();
  const resume = createMutation(() => ({
    mutationFn: () => {
      const fingerprint = JSON.stringify({ reason, version: run.version });
      if (pending?.fingerprint !== fingerprint) pending = { fingerprint, id: crypto.randomUUID() };
      return workflowsApi.control(run.run_id, { client_request_id: pending.id, expected_run_version: run.version, action: "resume", reason });
    },
    onSuccess: async () => { pending = null; reason = ""; await client.invalidateQueries({ queryKey: workflowRunKeys.all }); },
  }));
</script>
{#if allowed}
  <form class="flex flex-wrap items-end gap-2" onsubmit={(e) => { e.preventDefault(); if (reason.trim()) resume.mutate(); }}>
    <label class="min-w-48 flex-1 text-body-sm"><span class="block text-muted-foreground">Reason to resume</span><Input bind:value={reason} /></label>
    <Button type="submit" variant="outline" disabled={!reason.trim() || resume.isPending}>Resume run</Button>
  </form>
  {#if resume.error}<p role="alert" class="text-body-sm text-destructive">{resume.error instanceof ApiError ? controlErrorText(resume.error.code, resume.error.message) : "The run could not be resumed."}</p>{/if}
{/if}
