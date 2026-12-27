<script lang="ts">
  /** Copies this project's cards from the board of earlier releases: first a preview, then the import, each step live. */
  import { useQueryClient } from "@tanstack/svelte-query";
  import { SettingsRow } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { previewImport, runBoardWrite, type ImportReport as Report } from "#lib/api/board.ts";
  import { BOARD_IMPORT_PROGRESS_KEY } from "#lib/ws/events.ts";
  import { newRequestId } from "../board-model";
  import ImportProgress from "../ImportProgress.svelte";
  import ImportReport from "../ImportReport.svelte";
  import { reduceImport, type ImportProgressEvent, type ImportRun } from "../import-progress";

  type Props = { slug: string; nameOf: (id: string) => string; onImported: () => void };
  let { slug, nameOf, onImported }: Props = $props();
  const qc = useQueryClient();

  let report = $state.raw<Report | null>(null);
  let previewed = $state(false);
  let running = $state<"preview" | "import" | null>(null);
  let error = $state<string | null>(null);
  /** Kept while the server owes an answer, so the same import is never run twice. */
  let requestId: string | null = null;

  // The console's own steps of the run; the server's progress events move the same steps.
  const progress = (event: ImportProgressEvent) =>
    qc.setQueryData<ImportRun | null>(BOARD_IMPORT_PROGRESS_KEY, (run) => reduceImport(event.step === "started" ? null : (run ?? null), event));
  const own = $derived({ project: { slug }, index: 1 });
  function begin(kind: "preview" | "import") {
    running = kind;
    error = null;
    progress({ step: "started", dry_run: kind === "preview", total: 1 });
    progress({ ...own, step: "project" });
  }
  function finish(result: Report) {
    report = result;
    progress({ ...own, step: result.counts.conflicts ? "conflicts" : "imported", counts: result.counts });
    progress({ step: "done" });
  }
  function fail(message: string, said = message) { error = message; progress({ ...own, step: "failed", error: { message: said } }); }

  async function preview() {
    begin("preview");
    try { finish(await previewImport(slug)); previewed = true; }
    catch (cause) { report = null; previewed = false; fail(cause instanceof Error ? cause.message : "Could not preview the import."); }
    running = null;
  }
  async function start() {
    requestId ??= newRequestId();
    begin("import");
    const answer = await runBoardWrite<Report>("board_import_execute", { slug }, requestId);
    running = null;
    if (answer.ok) { requestId = null; previewed = false; finish(answer.value.result); onImported(); return; }
    if (!answer.uncertain) requestId = null;
    fail(answer.message, answer.uncertain ? "No answer from the server; the import may have run. Try again: it is not run twice." : answer.message);
  }
</script>

<SettingsRow label="Import from the previous board">
  {#snippet info()}<p>Copies this project's cards, lanes and live claims from the board of earlier releases. Card numbers stay; a second run only changes what changed there.</p>{/snippet}
  <ImportProgress />
  {#if error}<p role="alert" class="text-body-sm text-destructive">{error}</p>{/if}
  {#if report}<ImportReport {report} preview={previewed} {nameOf} />{/if}
  <div class="flex flex-wrap gap-2">
    <Button size="sm" variant="outline" disabled={running !== null} onclick={() => void preview()}>{running === "preview" ? "Checking…" : "Preview"}</Button>
    {#if previewed}<Button size="sm" disabled={running !== null} onclick={() => void start()}>{running === "import" ? "Importing…" : "Import"}</Button>{/if}
  </div>
</SettingsRow>
