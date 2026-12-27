<script lang="ts">
  /** Deletes a project for good, after its slug was typed. */
  import { createMutation, useQueryClient } from "@tanstack/svelte-query";
  import { toast } from "svelte-sonner";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import { deleteProject, projectKeys } from "#lib/api/projects.ts";

  type Props = { open: boolean; slug: string; title?: string | null; onDeleted?: () => void };
  let { open = $bindable(), slug, title, onDeleted }: Props = $props();
  const qc = useQueryClient();

  const remove = createMutation(() => ({
    mutationFn: () => deleteProject(slug),
    onSuccess: () => {
      toast.success(`Deleted project ${slug}`);
      open = false;
      void qc.invalidateQueries({ queryKey: projectKeys.list });
      qc.removeQueries({ queryKey: projectKeys.detail(slug) });
      onDeleted?.();
    },
  }));
</script>

<ConfirmDialog
  bind:open
  title={`Delete ${title || slug}?`}
  description="Its board, documents, reports and changelog go with it. This cannot be undone."
  requireText={slug}
  requireTextLabel="Type the slug to confirm"
  confirmLabel="Delete project"
  busyLabel="Deleting…"
  destructive
  busy={remove.isPending}
  error={remove.error?.message}
  onClose={() => remove.reset()}
  onConfirm={() => remove.mutate()}
/>
