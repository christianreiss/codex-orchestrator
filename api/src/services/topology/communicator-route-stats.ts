/**
 * Per-route counters for requests the communicator tunnels into the API
 * (`app.inject`). Those requests bypass the reverse proxy and are not logged,
 * so without this the busiest client calls could only be found with strace on a
 * host (2026-12-04). Process-local and in memory: a restart starts over.
 */
const WINDOW_MINUTES = 15;
const MAX_ROUTES = 400;
const OVERFLOW = 'OTHER (route table full)';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NUMBER = /^\d+$/;
const HEX = /^[0-9a-f]{24,}$/i;

/** `/host/agent-sessions/<uuid>/watchdog/activity?x=1` → `/host/agent-sessions/:id/watchdog/activity`. */
export function communicatorRoutePattern(path: string): string {
  const pathname = path.split('?', 1)[0] ?? '';
  return pathname
    .split('/')
    .map((segment) => (UUID.test(segment) || HEX.test(segment) ? ':id' : NUMBER.test(segment) ? ':n' : segment))
    .join('/')
    .slice(0, 200);
}

interface RouteCounter {
  total: number;
  errors: number;
  /** Requests per minute, indexed by absolute minute modulo WINDOW_MINUTES. */
  minutes: number[];
  minuteStamps: number[];
}

export class CommunicatorRouteStats {
  readonly startedAt = new Date().toISOString();
  readonly #routes = new Map<string, RouteCounter>();
  constructor(private readonly now: () => number = Date.now) {}

  count(method: string, path: string, status: number): void {
    let key = `${method.toUpperCase()} ${communicatorRoutePattern(path)}`;
    if (!this.#routes.has(key) && this.#routes.size >= MAX_ROUTES) key = OVERFLOW;
    let counter = this.#routes.get(key);
    if (!counter) {
      counter = {
        total: 0,
        errors: 0,
        minutes: new Array<number>(WINDOW_MINUTES).fill(0),
        minuteStamps: new Array<number>(WINDOW_MINUTES).fill(-1),
      };
      this.#routes.set(key, counter);
    }
    const minute = Math.floor(this.now() / 60_000),
      slot = minute % WINDOW_MINUTES;
    if (counter.minuteStamps[slot] !== minute) {
      counter.minuteStamps[slot] = minute;
      counter.minutes[slot] = 0;
    }
    counter.minutes[slot]!++;
    counter.total++;
    if (status >= 400) counter.errors++;
  }

  /** Busiest first. `recent` counts the last WINDOW_MINUTES full and current minutes. */
  snapshot() {
    const minute = Math.floor(this.now() / 60_000);
    const routes = [...this.#routes].map(([route, counter]) => {
      let recent = 0;
      for (let i = 0; i < WINDOW_MINUTES; i++)
        if (counter.minuteStamps[i]! > minute - WINDOW_MINUTES) recent += counter.minutes[i]!;
      return {
        route,
        total: counter.total,
        errors: counter.errors,
        recent,
        recent_per_second: Math.round((recent / (WINDOW_MINUTES * 60)) * 1000) / 1000,
      };
    });
    routes.sort((a, b) => b.recent - a.recent || b.total - a.total || a.route.localeCompare(b.route));
    return { since: this.startedAt, window_minutes: WINDOW_MINUTES, routes };
  }
}

export const communicatorRouteStats = new CommunicatorRouteStats();
