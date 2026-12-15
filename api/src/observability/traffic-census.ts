import { AsyncLocalStorage } from 'node:async_hooks';
import diagnosticsChannel from 'node:diagnostics_channel';

/**
 * Traffic census: what asks this process for work, and what that work costs in
 * SQL, counted per interval in memory.
 *
 * The goal it serves is a quiet server: asked, and writing, only when something
 * changes. To rank what still asks without anything changing, every interval
 * counts
 *
 * - HTTP requests by route pattern and client kind (including the requests a
 *   communicator tunnels in through `app.inject`, which no proxy log sees);
 * - WebSocket frames in and out by channel and frame type;
 * - internal timer ticks by name (owner deadlines and the few raw intervals);
 * - SQL statements and transactions, attributed to the request, frame or timer
 *   whose async context issued them;
 * - fleet MCP tool calls by tool name and engine, fleet Skill reads by slug and
 *   engine, and typed errors by code (fleet guidance proposal, M0).
 *
 * The MCP counts see `/mcp` only. `cxx-agent` tools (`agent_*`,
 * `resource_claim_*`, `advisor_*` …) reach the API as ordinary HTTP routes and
 * are counted there by route pattern. Skill reads from disk (native Claude, Grok
 * and Kimi Skills) never reach the server and are not counted. Git Director
 * verdicts are not counted here: the Director keeps the decided verdict itself.
 *
 * Nothing is written to the database. Each interval ends in one structured log
 * line, and `GET /admin/traffic` reads the running and the last full interval.
 * The cost is a few Map increments per event and one AsyncLocalStorage scope per
 * request, frame or timer tick. Statements are seen through mysql2's own
 * diagnostics channels, so the owner's held connection is counted as well.
 */

const MAX_KEYS = 400;
const OVERFLOW = 'OTHER (table full)';

interface Source {
  /** `http GET /route`, `ws communicator heartbeat`, `timer worker:quota` … */
  label: string;
  kind: 'http' | 'ws' | 'timer';
}

export interface DbCounts {
  statements: number;
  reads: number;
  writes: number;
  begins: number;
  commits: number;
  rollbacks: number;
}

const emptyDb = (): DbCounts => ({ statements: 0, reads: 0, writes: 0, begins: 0, commits: 0, rollbacks: 0 });

export interface CensusEntry {
  key: string;
  count: number;
}

export interface CensusSnapshot {
  since: string;
  until: string;
  seconds: number;
  http: CensusEntry[];
  ws: CensusEntry[];
  timers: CensusEntry[];
  mcp: {
    /** `<tool> | <engine>` for every `tools/call` of a tool this server serves. */
    tools: CensusEntry[];
    /** `<slug> | <engine>` for `resources/read skill://<slug>…` and `skill_retrieve`. */
    skill_reads: CensusEntry[];
  };
  /** `mcp <code>` for a failed tool call, `http <code>` for a typed HTTP error. */
  errors: CensusEntry[];
  db: {
    total: DbCounts;
    by_source: Array<{ source: string } & DbCounts>;
    statements: CensusEntry[];
  };
}

function bump(map: Map<string, number>, key: string, by = 1): void {
  const current = map.get(key);
  if (current !== undefined) map.set(key, current + by);
  else if (map.size < MAX_KEYS) map.set(key, by);
  else map.set(OVERFLOW, (map.get(OVERFLOW) ?? 0) + by);
}

function sorted(map: Map<string, number>, limit?: number): CensusEntry[] {
  const entries = [...map].map(([key, count]) => ({ key, count }));
  entries.sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));
  return limit === undefined ? entries : entries.slice(0, limit);
}

/** Error codes are identifiers such as `claim_connection_required`; anything else is counted as `other`. */
const ERROR_CODE = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;

const UUID_LIKE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ID_LIKE = /^(?:\d+|[0-9a-f]{16,})$/i;

/** `outbox:3f…-…` → `outbox:*`, `credentials:grant:12` → `credentials:grant:*`. */
export function timerName(key: string): string {
  return key
    .split(':')
    .map((part) => (UUID_LIKE.test(part) || ID_LIKE.test(part) || part.length > 48 ? '*' : part))
    .join(':')
    .slice(0, 120);
}

type StatementClass = 'read' | 'write' | 'begin' | 'commit' | 'rollback' | 'other';

const TABLE_AFTER = {
  insert: /^insert\s+(?:ignore\s+)?into\s+`?([\w$]+)/i,
  replace: /^replace\s+into\s+`?([\w$]+)/i,
  update: /^update\s+`?([\w$]+)/i,
  delete: /^delete\s+from\s+`?([\w$]+)/i,
  select: /\sfrom\s+(\(|`?[\w$]+)/i,
};

/** Verb, first table and class of one SQL text. Only the head is inspected. */
export function classifyStatement(sql: string): { verb: string; table: string; kind: StatementClass } {
  const head = sql.trimStart().slice(0, 2000);
  const verb = (/^[a-z]+/i.exec(head)?.[0] ?? '?').toUpperCase();
  switch (verb) {
    case 'SELECT':
    case 'WITH': {
      const from = TABLE_AFTER.select.exec(head)?.[1];
      return { verb: 'SELECT', table: !from ? '-' : from === '(' ? '(subquery)' : from.replace('`', ''), kind: 'read' };
    }
    case 'INSERT':
    case 'REPLACE':
    case 'UPDATE':
    case 'DELETE': {
      const pattern = TABLE_AFTER[verb.toLowerCase() as 'insert' | 'replace' | 'update' | 'delete'];
      return { verb, table: pattern.exec(head)?.[1] ?? '?', kind: 'write' };
    }
    case 'START':
    case 'BEGIN':
      return { verb: 'BEGIN', table: '-', kind: 'begin' };
    case 'COMMIT':
      return { verb: 'COMMIT', table: '-', kind: 'commit' };
    case 'ROLLBACK':
      return { verb: 'ROLLBACK', table: '-', kind: 'rollback' };
    default:
      return { verb, table: '-', kind: 'other' };
  }
}

const VERSION = /^\d{1,3}\.\d{1,3}\.\d{1,4}$/;
const PRODUCT = /^([A-Za-z][\w.-]{0,23})/;

export interface ClientRequest {
  headers: Record<string, string | string[] | undefined>;
  url?: string;
}

function header(req: ClientRequest, name: string): string {
  const value = req.headers[name];
  return (Array.isArray(value) ? value[0] : value) ?? '';
}

/**
 * Who is asking, from headers only. Kinds: `cxx <persona> [version]`, `android`,
 * `plasmoid` (a browser user agent with a bearer: the KDE widget's QML XHR),
 * `browser` (the console), `external`, `healthcheck`, `none`, or `ua:<product>`.
 */
export function clientKind(req: ClientRequest, route: string): string {
  const ua = header(req, 'user-agent');
  const persona = /^(cdx|clx|cgx|ckx|cxx)\//.exec(ua)?.[1];
  if (persona) {
    const version = header(req, 'x-cxx-version') || header(req, 'x-wrapper-version');
    return VERSION.test(version) ? `cxx ${persona} ${version}` : `cxx ${persona}`;
  }
  if (/^(cxx|cdx|clx|cgx|ckx)-/.test(ua)) return `cxx ${PRODUCT.exec(ua)?.[1] ?? 'tool'}`;
  if (/okhttp/i.test(ua)) return 'android';
  if (route === '/healthz' || route === '/readyz') return 'healthcheck';
  if (route.startsWith('/external/')) return 'external';
  if (/^Mozilla\//.test(ua)) return header(req, 'authorization') ? 'plasmoid' : 'browser';
  if (!ua) return 'none';
  return `ua:${PRODUCT.exec(ua)?.[1] ?? 'other'}`;
}

export class TrafficCensus {
  readonly #scope = new AsyncLocalStorage<Source>();
  #since = Date.now();
  #http = new Map<string, number>();
  #ws = new Map<string, number>();
  #timers = new Map<string, number>();
  #mcpTools = new Map<string, number>();
  #skillReads = new Map<string, number>();
  #errors = new Map<string, number>();
  #statements = new Map<string, number>();
  #db = new Map<string, DbCounts>();
  #total = emptyDb();
  #last: CensusSnapshot | null = null;
  #channels: Array<() => void> = [];

  constructor(private readonly now: () => number = Date.now) {
    this.#since = now();
  }

  /** Subscribes to mysql2's statement channels. Idempotent; `detach` undoes it. */
  attachDatabase(): void {
    if (this.#channels.length) return;
    for (const name of ['tracing:mysql2:query:start', 'tracing:mysql2:execute:start']) {
      const listener = (message: unknown) => {
        const query = (message as { query?: unknown } | null)?.query;
        if (typeof query === 'string') this.statement(query);
      };
      diagnosticsChannel.subscribe(name, listener);
      this.#channels.push(() => diagnosticsChannel.unsubscribe(name, listener));
    }
  }

  detachDatabase(): void {
    for (const off of this.#channels.splice(0)) off();
  }

  /** The label of the work running now, or `unattributed`. */
  current(): string {
    return this.#scope.getStore()?.label ?? 'unattributed';
  }

  currentKind(): Source['kind'] | undefined {
    return this.#scope.getStore()?.kind;
  }

  /** Runs `fn` as the named work; statements it issues are billed to `label`. */
  run<T>(kind: Source['kind'], label: string, fn: () => T): T {
    return this.#scope.run({ kind, label }, fn);
  }

  /** Renames the running work, e.g. once a frame's type has been parsed. */
  relabel(label: string): void {
    const store = this.#scope.getStore();
    if (store) store.label = label;
  }

  http(method: string, route: string, client: string, via?: string): void {
    bump(this.#http, `${method} ${route} | ${client}${via ? ` | via ${via}` : ''}`);
  }

  wsIn(channel: string, type: string): void {
    bump(this.#ws, `in ${channel} ${type}`);
  }

  wsOut(channel: string, type: string): void {
    bump(this.#ws, `out ${channel} ${type}`);
  }

  /** One timer callback; `run` executes under the timer's own scope. */
  tick<T>(name: string, run: () => T): T {
    bump(this.#timers, name);
    return this.run('timer', `timer ${name}`, run);
  }

  /** One `tools/call` of a served tool. Callers pass registered names only: the table caps at 400 keys. */
  mcpTool(tool: string, engine: string | null): void {
    bump(this.#mcpTools, `${tool} | ${engine ?? 'unknown'}`);
  }

  /** One read of a fleet Skill's manifest or support file. */
  skillRead(slug: string, engine: string | null): void {
    bump(this.#skillReads, `${slug} | ${engine ?? 'unknown'}`);
  }

  /** One typed error; `origin` is `mcp` or `http`. */
  error(origin: 'mcp' | 'http', code: string): void {
    bump(this.#errors, `${origin} ${ERROR_CODE.test(code) ? code : 'other'}`);
  }

  statement(sql: string): void {
    const { verb, table, kind } = classifyStatement(sql);
    const source = this.current();
    let counts = this.#db.get(source);
    if (!counts) {
      const key = this.#db.size < MAX_KEYS ? source : OVERFLOW;
      counts = this.#db.get(key) ?? emptyDb();
      this.#db.set(key, counts);
    }
    for (const target of [counts, this.#total]) {
      target.statements++;
      if (kind === 'read') target.reads++;
      else if (kind === 'write') target.writes++;
      else if (kind === 'begin') target.begins++;
      else if (kind === 'commit') target.commits++;
      else if (kind === 'rollback') target.rollbacks++;
    }
    bump(this.#statements, `${source} | ${verb} ${table}`);
  }

  /** The running interval; `limit` keeps a log line bounded. */
  snapshot(limit?: number): CensusSnapshot {
    const until = this.now();
    const bySource = [...this.#db].map(([source, counts]) => ({ source, ...counts }));
    bySource.sort((a, b) => b.statements - a.statements || a.source.localeCompare(b.source));
    return {
      since: new Date(this.#since).toISOString(),
      until: new Date(until).toISOString(),
      seconds: Math.round((until - this.#since) / 1000),
      http: sorted(this.#http, limit),
      ws: sorted(this.#ws, limit),
      timers: sorted(this.#timers, limit),
      mcp: { tools: sorted(this.#mcpTools, limit), skill_reads: sorted(this.#skillReads, limit) },
      errors: sorted(this.#errors, limit),
      db: {
        total: { ...this.#total },
        by_source: limit === undefined ? bySource : bySource.slice(0, limit),
        statements: sorted(this.#statements, limit),
      },
    };
  }

  /** Ends the interval: returns it in full and starts the next one empty. */
  rotate(): CensusSnapshot {
    const done = this.snapshot();
    this.#last = done;
    this.#since = this.now();
    this.#http = new Map();
    this.#ws = new Map();
    this.#timers = new Map();
    this.#mcpTools = new Map();
    this.#skillReads = new Map();
    this.#errors = new Map();
    this.#statements = new Map();
    this.#db = new Map();
    this.#total = emptyDb();
    return done;
  }

  last(): CensusSnapshot | null {
    return this.#last;
  }
}

/** A census with at most `limit` entries per list, for a bounded log line. */
export function trimCensus(snapshot: CensusSnapshot, limit: number): CensusSnapshot {
  return {
    ...snapshot,
    http: snapshot.http.slice(0, limit),
    ws: snapshot.ws.slice(0, limit),
    timers: snapshot.timers.slice(0, limit),
    mcp: { tools: snapshot.mcp.tools.slice(0, limit), skill_reads: snapshot.mcp.skill_reads.slice(0, limit) },
    errors: snapshot.errors.slice(0, limit),
    db: {
      total: snapshot.db.total,
      by_source: snapshot.db.by_source.slice(0, limit),
      statements: snapshot.db.statements.slice(0, limit),
    },
  };
}

export interface CensusLogger {
  info(object: Record<string, unknown>, message: string): void;
}

/**
 * Starts the periodic `traffic census` log line and the statement count.
 * `intervalSeconds` 0 keeps the counters (for the admin read) without the line.
 * The returned stop writes the last, partial interval.
 */
export function startTrafficCensus(
  log: CensusLogger,
  intervalSeconds: number,
  census: TrafficCensus = trafficCensus,
): () => void {
  census.attachDatabase();
  const write = () => log.info({ census: trimCensus(census.rotate(), CENSUS_LOG_LIMIT) }, 'traffic census');
  const timer = intervalSeconds > 0 ? setInterval(write, intervalSeconds * 1000) : undefined;
  timer?.unref();
  return () => {
    if (timer) {
      clearInterval(timer);
      write();
    }
    census.detachDatabase();
  };
}

/** Process-wide, like `wsPublisher`: one API process, one census. */
export const trafficCensus = new TrafficCensus();

/** Entries per list in the periodic log line; the admin read has them all. */
export const CENSUS_LOG_LIMIT = 40;
