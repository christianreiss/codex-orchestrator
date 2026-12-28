/**
 * Runs in flight and their results, in memory only.
 *
 * A script may take 15 minutes, while an MCP client gives up on a tool call
 * after 35 seconds. So a run belongs to the server: the call that starts it
 * waits a little, and `browser_result` picks it up later. What a script
 * returned may be private, so it is never written to disk; after an API restart
 * a run answers `unknown`.
 */
import { ConflictError } from '../../http/errors.js';
import type { McpContent } from './reply.js';

export type RunStatus = 'running' | 'ok' | 'error' | 'unknown';
export interface RunResult {
  status: Exclude<RunStatus, 'running'>;
  content: McpContent[];
}
export interface BrowserRun {
  id: string;
  taskId: string;
  startedAt: number;
  endedAt: number | null;
  result: RunResult | null;
  settled: Promise<void>;
  bytes: number;
}

const sizeOf = (result: RunResult): number => result.content.reduce((sum, part) => sum + (part.type === 'image' ? part.data.length : part.text.length), 0);

const RESULT_KEEP_MS = 10 * 60_000;
export const MAX_RUNNING = 12;
/** All finished results together. Pictures make up nearly all of it; the oldest go first. */
export const MAX_KEPT_BYTES = 96 * 1024 * 1024;

export class BrowserRuns {
  private readonly runs = new Map<string, BrowserRun>();

  private prune(): void {
    const cutoff = Date.now() - RESULT_KEEP_MS;
    for (const [id, run] of this.runs) if (run.endedAt !== null && run.endedAt < cutoff) this.runs.delete(id);
  }

  private shrink(newest: BrowserRun): void {
    const finished = [...this.runs.values()].filter((run) => run.endedAt !== null).sort((a, b) => a.endedAt! - b.endedAt!);
    let kept = finished.reduce((sum, run) => sum + run.bytes, 0);
    for (const run of finished) {
      if (kept <= MAX_KEPT_BYTES || run === newest) return;
      kept -= run.bytes;
      this.runs.delete(run.id);
    }
  }

  get(id: string): BrowserRun | null {
    this.prune();
    return this.runs.get(id) ?? null;
  }

  running(taskId?: string): BrowserRun[] {
    return [...this.runs.values()].filter((run) => run.endedAt === null && (!taskId || run.taskId === taskId));
  }

  /** `work` never rejects a caller: whatever goes wrong becomes the run's result. */
  start(id: string, taskId: string, work: () => Promise<RunResult>): BrowserRun {
    this.prune();
    const busy = this.running(taskId)[0];
    if (busy) throw new ConflictError('A script is still running in this task. Fetch it with browser_result before you start the next one.', 'browser_task_busy', { run_id: busy.id });
    if (this.running().length >= MAX_RUNNING)
      throw new ConflictError(`The browser already runs ${MAX_RUNNING} scripts. Try again in a moment.`, 'browser_busy', { retryable: true });
    const run: BrowserRun = { id, taskId, startedAt: Date.now(), endedAt: null, result: null, settled: Promise.resolve(), bytes: 0 };
    this.runs.set(id, run);
    run.settled = work().then((result) => {
      run.result = result;
      run.endedAt = Date.now();
      run.bytes = sizeOf(result);
      this.shrink(run);
    });
    return run;
  }

  async wait(run: BrowserRun, seconds: number): Promise<void> {
    if (run.endedAt !== null || seconds <= 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([run.settled, new Promise<void>((resolve) => { timer = setTimeout(resolve, seconds * 1000); })]);
    clearTimeout(timer);
  }
}
