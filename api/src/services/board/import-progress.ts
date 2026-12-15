/**
 * Live progress of a board import (card #3 P5; operator directive 2026-12-15:
 * every remote or long-running step is shown live, step by step).
 *
 * The boot import at upgrade and the console's preview and import report each
 * project as it goes. The transports publish every step as the admin WebSocket
 * event `board.import.progress` (documented in docs/interface-api.md):
 *
 *   started    total projects of the run
 *   project    project N of M (index, slug) begins
 *   imported   its import committed (or, on a preview, would change nothing
 *              that conflicts); `counts` is the report's counts
 *   conflicts  as imported, but cards changed on both boards were left alone
 *   failed     its import was refused or failed; `error` is {code, message}
 *   done       the run ended; `summary` counts imported, conflicts and failed
 *
 * A preview carries `dry_run: true` and writes nothing. One run shares one
 * `run_id`; `at` is the time of the step.
 */
import { randomUUID } from 'node:crypto';
import type { CocoImportReport } from './import-coco.js';
import { toBoardErrorBody } from './errors.js';

export const IMPORT_PROGRESS_EVENT = 'board.import.progress';

export type ImportProgressStep = 'started' | 'project' | 'imported' | 'conflicts' | 'failed' | 'done';
export type ImportTrigger = 'boot' | 'console';

export interface ImportProgressEvent {
  run_id: string;
  trigger: ImportTrigger;
  dry_run: boolean;
  step: ImportProgressStep;
  /** Projects in the run. */
  total: number;
  /** 1-based position of the project; null for started and done. */
  index: number | null;
  project: { id: number; slug: string } | null;
  counts: CocoImportReport['counts'] | null;
  error: { code: string; message: string } | null;
  summary: { imported: number; conflicts: number; failed: number } | null;
  at: string;
}

export type ImportProgressSink = (event: ImportProgressEvent) => void;

/** Reports one run. Every call is safe to make with no sink. */
export class ImportProgress {
  readonly runId = randomUUID();
  private readonly summary = { imported: 0, conflicts: 0, failed: 0 };

  constructor(
    private readonly sink: ImportProgressSink | undefined,
    private readonly run: { trigger: ImportTrigger; dryRun: boolean; total: number },
  ) {}

  private emit(step: ImportProgressStep, fields: Partial<ImportProgressEvent> = {}): void {
    if (!this.sink) return;
    try {
      this.sink({
        run_id: this.runId,
        trigger: this.run.trigger,
        dry_run: this.run.dryRun,
        step,
        total: this.run.total,
        index: null,
        project: null,
        counts: null,
        error: null,
        summary: null,
        at: new Date().toISOString(),
        ...fields,
      });
    } catch {
      /* progress is best effort; the import goes on */
    }
  }

  started(): void {
    this.emit('started');
  }

  project(index: number, project: { id: number; slug: string }): void {
    this.emit('project', { index, project: { id: project.id, slug: project.slug } });
  }

  result(index: number, project: { id: number; slug: string }, report: Pick<CocoImportReport, 'counts'>): void {
    const conflicts = report.counts.conflicts > 0;
    this.summary[conflicts ? 'conflicts' : 'imported'] += 1;
    this.emit(conflicts ? 'conflicts' : 'imported', { index, project: { id: project.id, slug: project.slug }, counts: report.counts });
  }

  failed(index: number, project: { id: number; slug: string }, error: unknown): void {
    this.summary.failed += 1;
    const body = toBoardErrorBody(error) as { code?: unknown; message?: unknown };
    this.emit('failed', {
      index,
      project: { id: project.id, slug: project.slug },
      error: { code: String(body.code ?? 'internal'), message: String(body.message ?? 'The import failed.') },
    });
  }

  done(): void {
    this.emit('done', { summary: { ...this.summary } });
  }
}
