<script lang="ts">
  /**
   * One project's board settings, for `projects.manage`: the template (fixed
   * once the board exists), the lanes (title, kind, WIP limit, expected roles,
   * next lane; order by Move up / Move down, never drag-only), labels and
   * areas, the lease lifetime and the grace after a holder disconnects, the
   * import of the earlier board (preview, then import) and exports.
   *
   * Every change saves on its own button and says so beside it; a refusal
   * stays beside the control (INT-3, INT-5).
   */
  import { createQuery, useQueryClient } from "@tanstack/svelte-query";
  import ArrowUp from "@lucide/svelte/icons/arrow-up";
  import ArrowDown from "@lucide/svelte/icons/arrow-down";
  import * as Sheet from "#lib/components/ui/sheet/index.ts";
  import * as Dialog from "#lib/components/ui/dialog/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  import { Checkbox } from "#lib/components/ui/checkbox/index.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import FormField from "#lib/components/ui/form-field/FormField.svelte";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import StateBlock from "#lib/components/page/StateBlock.svelte";
  import Timestamp from "#lib/components/page/Timestamp.svelte";
  import { base } from "#lib/utils/base-path.ts";
  import ImportReport from "./ImportReport.svelte";
  import ImportProgress from "./ImportProgress.svelte";
  import { reduceImport, type ImportProgressEvent, type ImportRun } from "./import-progress";
  import { BOARD_IMPORT_PROGRESS_KEY } from "#lib/ws/events.ts";
  import { fieldErrorMap, newRequestId } from "./board-model";
  import {
    boardKeys,
    fetchExports,
    previewImport,
    runBoardWrite,
    type BoardColumn,
    type BoardView,
    type ImportReport as Report,
  } from "#lib/api/board.ts";

  let { open = $bindable(), slug, board, nameOf }: { open: boolean; slug: string; board: BoardView; nameOf: (id: string) => string } = $props();

  const qc = useQueryClient();
  const refresh = () => void qc.invalidateQueries({ queryKey: boardKeys.all });
  const KIND_WORDS: Record<string, string> = { intake: "Intake", work: "Work", terminal: "Done (terminal)", blocked: "Blocked" };
  // The fleet-fixed role vocabulary (project-board-roles.ts); a typed list, not a query-key-shaped `as const`.
  const ROLES: readonly string[] = ["plan", "code", "review", "verify", "ops"];
  const fixedLanes = $derived(board.template === "evidence");

  // ── board: title, lease lifetime, grace ──
  let title = $state("");
  let ttlMinutes = $state("");
  let graceMinutes = $state("");
  let boardBusy = $state(false);
  let boardMessage = $state<{ ok: boolean; text: string } | null>(null);
  let boardErrors = $state<Record<string, string>>({});
  $effect(() => {
    if (!open) return;
    title = board.board.title;
    ttlMinutes = String(Math.round(board.settings.lease_ttl_seconds / 60));
    graceMinutes = String(Math.round(board.settings.disconnect_grace_seconds / 60));
    boardMessage = null;
  });
  async function saveBoard(event: SubmitEvent) {
    event.preventDefault();
    const input: Record<string, unknown> = { slug };
    if (title.trim() !== board.board.title) input.title = title.trim();
    const ttl = Number(ttlMinutes) * 60;
    const grace = Number(graceMinutes) * 60;
    if (ttl !== board.settings.lease_ttl_seconds) input.lease_ttl_seconds = ttl;
    if (grace !== board.settings.disconnect_grace_seconds) input.disconnect_grace_seconds = grace;
    if (Object.keys(input).length === 1) { boardMessage = { ok: true, text: "Nothing changed." }; return; }
    boardBusy = true;
    const result = await runBoardWrite("board_settings_update", input, newRequestId());
    boardBusy = false;
    boardErrors = result.ok ? {} : fieldErrorMap(result.error?.field_errors);
    boardMessage = result.ok ? { ok: true, text: "Saved." } : { ok: false, text: result.message };
    if (result.ok) refresh();
  }

  // ── lanes ──
  let laneError = $state<{ key: string; text: string } | null>(null);
  let laneBusy = $state<string | null>(null);
  async function laneWrite(key: string, name: "board_column_upsert" | "board_column_delete", input: Record<string, unknown>): Promise<boolean> {
    laneBusy = key;
    const result = await runBoardWrite(name, { slug, ...input }, newRequestId());
    laneBusy = null;
    if (result.ok) { laneError = null; refresh(); return true; }
    laneError = { key, text: result.error?.field_errors?.map((error) => `${error.message}${error.next_step ? ` ${error.next_step}` : ""}`).join(" ") || result.message };
    return false;
  }

  let editOpen = $state(false);
  let editing = $state<BoardColumn | null>(null);
  let editValues = $state({ key: "", title: "", meaning: "", kind: "work", wip: "", next: "", roles: [] as string[] });
  let editErrors = $state<Record<string, string>>({});
  let editError = $state<string | null>(null);
  let editBusy = $state(false);
  function openEdit(column: BoardColumn | null) {
    editing = column;
    editValues = column
      ? { key: column.key, title: column.title, meaning: column.meaning ?? "", kind: column.kind, wip: column.wip_limit ? String(column.wip_limit) : "", next: column.next ?? "", roles: [...(column.allowed_roles ?? [])] }
      : { key: "", title: "", meaning: "", kind: "work", wip: "", next: "", roles: [] };
    editErrors = {};
    editError = null;
    editOpen = true;
  }
  async function saveLane(event: SubmitEvent) {
    event.preventDefault();
    const locked = editing?.template_locked || fixedLanes;
    const input: Record<string, unknown> = editing ? { column: editing.key } : { key: editValues.key.trim() };
    const wip = editValues.wip.trim() ? Number(editValues.wip) : null;
    const set = (key: string, value: unknown, before: unknown) => { if (!editing || JSON.stringify(value ?? null) !== JSON.stringify(before ?? null)) input[key] = value; };
    set("title", editValues.title.trim(), editing?.title);
    set("wip_limit", wip, editing?.wip_limit);
    if (!locked) {
      set("meaning", editValues.meaning.trim() || null, editing?.meaning);
      set("kind", editValues.kind, editing?.kind ?? "work");
      set("next", editValues.next || null, editing?.next);
      set("allowed_roles", editValues.roles.length ? editValues.roles : null, editing?.allowed_roles);
    }
    editBusy = true;
    const result = await runBoardWrite("board_column_upsert", { slug, ...input }, newRequestId());
    editBusy = false;
    if (result.ok) { editOpen = false; refresh(); return; }
    editErrors = fieldErrorMap(result.error?.field_errors);
    editError = result.message;
  }

  let deleteOpen = $state(false);
  let deleting = $state<BoardColumn | null>(null);
  let deleteError = $state<string | null>(null);
  async function deleteLane() {
    if (!deleting) return;
    const ok = await laneWrite(deleting.key, "board_column_delete", { column: deleting.key });
    if (ok) deleteOpen = false;
    else deleteError = laneError?.text ?? "Could not delete the lane.";
  }

  // ── labels and areas ──
  let labelKind = $state("label");
  let labelName = $state("");
  let labelError = $state<string | null>(null);
  let labelBusy = $state(false);
  async function defineLabel(input: Record<string, unknown>) {
    labelBusy = true;
    const result = await runBoardWrite("board_label_define", { slug, ...input }, newRequestId());
    labelBusy = false;
    labelError = result.ok ? null : result.message;
    if (result.ok) { labelName = ""; refresh(); }
  }

  // ── import ──
  let preview = $state<Report | null>(null);
  let imported = $state<Report | null>(null);
  let importBusy = $state(false);
  let importError = $state<string | null>(null);
  let importId = $state<string | null>(null);
  // The console's own steps of the run; the server's progress events move the same steps.
  const progress = (event: ImportProgressEvent) =>
    qc.setQueryData<ImportRun | null>(BOARD_IMPORT_PROGRESS_KEY, (run) => reduceImport(event.phase === "started" ? null : (run ?? null), event));
  const finished = (report: Report, mode: "preview" | "import") => {
    progress({ phase: report.conflicts.length ? "conflicts" : "imported", mode, project: slug, counts: report.counts, conflicts: report.conflicts.length });
    progress({ phase: "done" });
  };
  async function runPreview() {
    importBusy = true;
    imported = null;
    progress({ phase: "started", mode: "preview", projects: [slug] });
    progress({ phase: "project", project: slug });
    try {
      preview = await previewImport(slug);
      importError = null;
      finished(preview, "preview");
    } catch (error) {
      preview = null;
      importError = error instanceof Error ? error.message : "Could not preview the import.";
      progress({ phase: "failed", project: slug, message: importError });
    } finally {
      importBusy = false;
    }
  }
  async function runImport() {
    importId ??= newRequestId();
    importBusy = true;
    progress({ phase: "started", mode: "import", projects: [slug] });
    progress({ phase: "project", project: slug });
    const result = await runBoardWrite<Report>("board_import_execute", { slug }, importId);
    importBusy = false;
    if (result.ok) { imported = result.value.result; preview = null; importId = null; importError = null; finished(imported, "import"); refresh(); return; }
    importError = result.message;
    progress({ phase: "failed", project: slug, message: result.uncertain ? "No answer from the server; the import may have run. Try again: it is not run twice." : result.message });
    if (!result.uncertain) importId = null;
  }

  // ── export ──
  const exportsQuery = createQuery(() => ({ queryKey: boardKeys.exports(slug), queryFn: () => fetchExports(slug), enabled: open }));
  let exportBusy = $state(false);
  let exportError = $state<string | null>(null);
  async function createExport() {
    exportBusy = true;
    const result = await runBoardWrite("board_export_create", { slug }, newRequestId());
    exportBusy = false;
    exportError = result.ok ? null : result.message;
    if (result.ok) void qc.invalidateQueries({ queryKey: boardKeys.exports(slug) });
  }
  const size = (bytes: number) => (bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`);
</script>

<Sheet.Root bind:open>
  <Sheet.Content side="right" class="w-full overflow-y-auto sm:max-w-2xl">
    <Sheet.Header>
      <Sheet.Title>Board settings</Sheet.Title>
      <Sheet.Description>{board.board.title} · {board.template === "evidence" ? "Evidence board: fixed lanes and rules" : `Free board${board.preset ? ` (${board.preset} lanes)` : ""}`}. The template is fixed once a board exists.</Sheet.Description>
    </Sheet.Header>

    <div class="mt-4 space-y-8">
      <section aria-labelledby="settings-board" class="space-y-3">
        <h3 id="settings-board" class="text-body font-semibold">Board and leases</h3>
        <form class="space-y-3" onsubmit={saveBoard} novalidate>
          <FormField id="settings-title" label="Title" error={boardErrors.title}>
            {#snippet children(control)}<Input id="settings-title" bind:value={title} aria-describedby={control.describedBy} />{/snippet}
          </FormField>
          <FormField id="settings-ttl" label="Lease lifetime (minutes)" hint="How long a lease lives without its holder; an attached agent keeps it while connected." error={boardErrors.lease_ttl_seconds}>
            {#snippet children(control)}<Input id="settings-ttl" type="number" min="1" bind:value={ttlMinutes} aria-describedby={control.describedBy} aria-invalid={control.invalid} />{/snippet}
          </FormField>
          <FormField id="settings-grace" label="Grace after a disconnect (minutes)" hint="A disconnected agent's lease lapses this long after it left." error={boardErrors.disconnect_grace_seconds}>
            {#snippet children(control)}<Input id="settings-grace" type="number" min="1" bind:value={graceMinutes} aria-describedby={control.describedBy} aria-invalid={control.invalid} />{/snippet}
          </FormField>
          <div class="flex flex-wrap items-center gap-2">
            <Button type="submit" size="sm" disabled={boardBusy}>{boardBusy ? "Saving…" : "Save board settings"}</Button>
            {#if boardMessage}<span role={boardMessage.ok ? "status" : "alert"} class="text-body-sm {boardMessage.ok ? 'text-muted-foreground' : 'text-destructive'}">{boardMessage.text}</span>{/if}
          </div>
        </form>
      </section>

      <section aria-labelledby="settings-lanes" class="space-y-3">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <h3 id="settings-lanes" class="text-body font-semibold">Lanes</h3>
          {#if !fixedLanes}<Button size="sm" variant="outline" onclick={() => openEdit(null)}>Add lane</Button>{/if}
        </div>
        {#if fixedLanes}<p class="text-body-sm text-muted-foreground">This template fixes its lanes and rules; titles, WIP limits and colours change.</p>{/if}
        <ol class="divide-y divide-border rounded-lg border border-border">
          {#each board.columns as column, index (column.id)}
            {@const locked = column.template_locked || fixedLanes}
            <li class="space-y-1 p-3">
              <div class="flex flex-wrap items-center gap-2">
                <span class="min-w-0 flex-1 break-words font-medium">{column.title}</span>
                <span class="text-body-sm text-muted-foreground">{KIND_WORDS[column.kind]}{column.wip_limit ? ` · WIP ${column.wip_limit}` : ""}{column.next ? ` · next: ${board.columns.find((entry) => entry.key === column.next)?.title ?? column.next}` : ""}</span>
              </div>
              <p class="font-mono text-caption text-muted-foreground">{column.key}{column.allowed_roles?.length ? ` · ${column.allowed_roles.join(", ")}` : ""} · {column.count} {column.count === 1 ? "card" : "cards"}</p>
              <div class="flex flex-wrap gap-1">
                <Button size="sm" variant="ghost" disabled={locked || index === 0 || laneBusy !== null} onclick={() => void laneWrite(column.key, "board_column_upsert", { column: column.key, move: "up" })}><ArrowUp class="h-4 w-4" /> Move up</Button>
                <Button size="sm" variant="ghost" disabled={locked || index === board.columns.length - 1 || laneBusy !== null} onclick={() => void laneWrite(column.key, "board_column_upsert", { column: column.key, move: "down" })}><ArrowDown class="h-4 w-4" /> Move down</Button>
                <Button size="sm" variant="ghost" onclick={() => openEdit(column)}>Edit…</Button>
                {#if !locked}<Button size="sm" variant="ghost" onclick={() => { deleting = column; deleteError = null; deleteOpen = true; }}>Delete…</Button>{/if}
              </div>
              {#if laneError?.key === column.key && !deleteOpen}<p role="alert" class="text-body-sm text-destructive">{laneError.text}</p>{/if}
            </li>
          {/each}
        </ol>
      </section>

      <section aria-labelledby="settings-labels" class="space-y-3">
        <h3 id="settings-labels" class="text-body font-semibold">Labels and areas</h3>
        {#if board.labels.length}
          <ul class="space-y-1">
            {#each board.labels as label (label.kind + label.name)}
              <li class="flex flex-wrap items-center gap-2 text-body-sm">
                <span class="min-w-0 flex-1 break-words">{label.name}</span>
                <span class="text-muted-foreground">{label.kind === "area" ? "Area" : "Label"}</span>
                <Button size="sm" variant="ghost" disabled={labelBusy} onclick={() => void defineLabel({ kind: label.kind, name: label.name, archived: true })}>Archive</Button>
              </li>
            {/each}
          </ul>
        {:else}
          <p class="text-body-sm text-muted-foreground">No labels or areas defined. Cards may still carry free label names.</p>
        {/if}
        <form class="flex flex-wrap items-end gap-2" onsubmit={(event) => { event.preventDefault(); if (labelName.trim()) void defineLabel({ kind: labelKind, name: labelName.trim() }); }}>
          <div class="grid gap-1">
            <label for="settings-label-kind" class="text-body-sm font-medium">Kind</label>
            <SimpleSelect id="settings-label-kind" options={[{ value: "label", label: "Label" }, { value: "area", label: "Area" }]} value={labelKind} onValueChange={(value) => (labelKind = value)} class="w-32" />
          </div>
          <div class="grid min-w-[min(12rem,100%)] flex-1 gap-1">
            <label for="settings-label-name" class="text-body-sm font-medium">Name</label>
            <Input id="settings-label-name" bind:value={labelName} maxlength={64} />
          </div>
          <Button type="submit" size="sm" variant="outline" disabled={labelBusy || !labelName.trim()}>Add</Button>
        </form>
        {#if labelError}<p role="alert" class="text-body-sm text-destructive">{labelError}</p>{/if}
      </section>

      <section aria-labelledby="settings-import" class="space-y-3">
        <h3 id="settings-import" class="text-body font-semibold">Import from the earlier board</h3>
        <p class="text-body-sm text-muted-foreground">Copies this project's cards, lanes and live claims from the board of earlier releases. Ids and card numbers stay; running it again changes only what changed there.</p>
        <div class="flex flex-wrap gap-2">
          <Button size="sm" variant="outline" disabled={importBusy} onclick={() => void runPreview()}>{importBusy && !preview ? "Checking…" : "Preview"}</Button>
          {#if preview}<Button size="sm" disabled={importBusy} onclick={() => void runImport()}>{importBusy ? "Importing…" : "Import"}</Button>{/if}
        </div>
        <ImportProgress />
        {#if importError}<p role="alert" class="text-body-sm text-destructive">{importError}</p>{/if}
        {#if preview}<ImportReport report={preview} preview {nameOf} />{/if}
        {#if imported}<p role="status" class="text-body-sm text-muted-foreground">Imported.</p><ImportReport report={imported} preview={false} {nameOf} />{/if}
      </section>

      <section aria-labelledby="settings-export" class="space-y-3">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <h3 id="settings-export" class="text-body font-semibold">Export</h3>
          <Button size="sm" variant="outline" disabled={exportBusy} onclick={() => void createExport()}>{exportBusy ? "Creating…" : "Create export"}</Button>
        </div>
        {#if exportError}<p role="alert" class="text-body-sm text-destructive">{exportError}</p>{/if}
        {#if exportsQuery.isError}
          <StateBlock state="error" cause={exportsQuery.error} message={`Could not load the exports: ${exportsQuery.error.message}`} onRetry={() => void exportsQuery.refetch()} />
        {:else if exportsQuery.isPending}
          <StateBlock state="loading" message="Loading the exports" rows={2} />
        {:else if !exportsQuery.data.exports.length}
          <p class="text-body-sm text-muted-foreground">No exports yet. An export keeps for seven days.</p>
        {:else}
          <ul class="space-y-2">
            {#each exportsQuery.data.exports as row (row.id)}
              <li class="space-y-0.5 text-body-sm">
                <p><Timestamp value={row.created_at} /> · {size(row.size_bytes)} · expires <Timestamp value={row.expires_at} /></p>
                <p class="break-all font-mono text-caption text-muted-foreground">sha256 {row.sha256}</p>
                <a class="inline-flex min-h-8 items-center underline" href={`${base}${row.download}`} download>Download</a>
              </li>
            {/each}
          </ul>
        {/if}
      </section>
    </div>
  </Sheet.Content>
</Sheet.Root>

<Dialog.Root bind:open={editOpen}>
  <Dialog.Content size="lg">
    <Dialog.Header>
      <Dialog.Title>{editing ? `Lane ${editing.title}` : "Add lane"}</Dialog.Title>
      <Dialog.Description>{editing?.template_locked || fixedLanes ? "The template fixes this lane: its title, WIP limit and colour change." : "Moves are never refused on a free board; roles and limits are advice the move records."}</Dialog.Description>
    </Dialog.Header>
    <form class="space-y-3" onsubmit={saveLane} novalidate>
      {#if editError}<p role="alert" class="text-body-sm text-destructive">{editError}</p>{/if}
      {#if !editing}
        <FormField id="lane-key" label="Key" hint="Agents and links name the lane by it; it never changes. Lower-case letters, digits and underscores." error={editErrors.key} required>
          {#snippet children(control)}<Input id="lane-key" bind:value={editValues.key} class="font-mono" aria-describedby={control.describedBy} aria-invalid={control.invalid} />{/snippet}
        </FormField>
      {/if}
      <FormField id="lane-title" label="Title" error={editErrors.title} required>
        {#snippet children(control)}<Input id="lane-title" bind:value={editValues.title} aria-describedby={control.describedBy} aria-invalid={control.invalid} />{/snippet}
      </FormField>
      <FormField id="lane-wip" label="WIP limit" hint="Leave empty for no limit." error={editErrors.wip_limit}>
        {#snippet children(control)}<Input id="lane-wip" type="number" min="1" max="999" bind:value={editValues.wip} aria-describedby={control.describedBy} aria-invalid={control.invalid} />{/snippet}
      </FormField>
      {#if !(editing?.template_locked || fixedLanes)}
        <FormField id="lane-kind" label="Kind" error={editErrors.kind}>
          {#snippet children()}<SimpleSelect id="lane-kind" options={Object.entries(KIND_WORDS).map(([value, label]) => ({ value, label }))} value={editValues.kind} onValueChange={(value) => (editValues.kind = value)} />{/snippet}
        </FormField>
        <FormField id="lane-next" label="Next lane" hint="Where a plain release moves a card from here." error={editErrors.next}>
          {#snippet children()}<SimpleSelect id="lane-next" options={[{ value: "", label: "None" }, ...board.columns.filter((column) => column.key !== editing?.key).map((column) => ({ value: column.key, label: column.title }))]} value={editValues.next} onValueChange={(value) => (editValues.next = value)} />{/snippet}
        </FormField>
        <fieldset class="space-y-1">
          <legend class="text-body-sm font-medium">Expected roles</legend>
          <p class="text-body-sm text-muted-foreground">None chosen: anyone.</p>
          <div class="flex flex-wrap gap-x-4 gap-y-1">
            {#each ROLES as role (role)}
              <div class="flex items-center gap-2">
                <Checkbox id={`lane-role-${role}`} checked={editValues.roles.includes(role)} onCheckedChange={(value) => (editValues.roles = value ? [...editValues.roles, role] : editValues.roles.filter((entry) => entry !== role))} />
                <label for={`lane-role-${role}`} class="text-body-sm">{role}</label>
              </div>
            {/each}
          </div>
          {#if editErrors.allowed_roles}<p class="text-body-sm text-destructive">{editErrors.allowed_roles}</p>{/if}
        </fieldset>
        <FormField id="lane-meaning" label="Meaning" hint="One line on what a card in this lane means." error={editErrors.meaning}>
          {#snippet children(control)}<Textarea id="lane-meaning" rows={2} bind:value={editValues.meaning} aria-describedby={control.describedBy} />{/snippet}
        </FormField>
      {/if}
      <Dialog.Footer>
        <Button type="button" variant="ghost" onclick={() => (editOpen = false)}>Cancel</Button>
        <Button type="submit" disabled={editBusy}>{editBusy ? "Saving…" : editing ? "Save lane" : "Add lane"}</Button>
      </Dialog.Footer>
    </form>
  </Dialog.Content>
</Dialog.Root>

<ConfirmDialog
  bind:open={deleteOpen}
  title={deleting ? `Delete lane “${deleting.title}”?` : "Delete lane?"}
  description="The lane leaves the board. A lane that still holds cards, active or archived, is not deleted; lanes that advance to it stop advancing anywhere."
  confirmLabel="Delete lane"
  busyLabel="Deleting…"
  destructive
  busy={laneBusy !== null}
  error={deleteError}
  onConfirm={deleteLane}
/>
