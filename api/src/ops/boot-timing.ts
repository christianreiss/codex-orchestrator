import { performance } from 'node:perf_hooks';

/** Records how long each named step of a sequence took: a lap ends the step running since the
 * previous lap, or since the clock started. */
export class StepClock {
  readonly steps: Array<readonly [string, number]> = [];
  #last: number;
  constructor(
    private readonly now: () => number = () => performance.now(),
    start = now(),
  ) {
    this.#last = start;
  }
  lap(name: string): void {
    const at = this.now();
    this.steps.push([name, at - this.#last]);
    this.#last = at;
  }
}

/**
 * Wall-clock phases of one process start. The clock starts at the process's own start
 * (`performance.timeOrigin`), so loading the bundle counts as the first phase. A deploy leaves
 * the API unreachable for the whole start; this line says where that time went.
 */
export class BootTimer extends StepClock {
  #hydration: ReadonlyArray<readonly [string, number]> = [];
  /** `performance.now()` counts from the process start, so the default first step starts at 0. */
  constructor(now: () => number = () => performance.now(), start = 0) {
    super(now, start);
  }
  /** Per-step durations of owner hydration; the line names the slowest of them. */
  hydration(steps: ReadonlyArray<readonly [string, number]>): void {
    this.#hydration = steps;
  }
  summary(slowest = 8): { total_ms: number; phases_ms: Record<string, number>; hydration_slowest_ms: Record<string, number> } {
    const phases: Record<string, number> = {};
    for (const [name, ms] of this.steps) phases[name] = (phases[name] ?? 0) + Math.round(ms);
    return {
      total_ms: Math.round(this.steps.reduce((sum, [, ms]) => sum + ms, 0)),
      phases_ms: phases,
      hydration_slowest_ms: Object.fromEntries(
        this.#hydration
          .toSorted((a, b) => b[1] - a[1])
          .slice(0, slowest)
          .map(([name, ms]) => [name, Math.round(ms)]),
      ),
    };
  }
  line(): string {
    const { total_ms, phases_ms, hydration_slowest_ms } = this.summary();
    const list = (values: Record<string, number>) =>
      Object.entries(values)
        .map(([name, ms]) => `${name}=${ms}`)
        .join(' ');
    return `boot took ${total_ms} ms: ${list(phases_ms)}; slowest hydration steps (ms): ${list(hydration_slowest_ms)}`;
  }
}
