import { ApiError } from '../../http/errors.js';
import { stateTableName, type OwnedTableName } from './catalog.js';
import type { OwnerStateSnapshot, StateMetadataUsage } from './store.js';

export interface OwnerStateLimits {
  readonly rowsPerTable: number;
  readonly totalRows: number;
  readonly metadataBytes: number;
}
export const DEFAULT_OWNER_STATE_LIMITS: OwnerStateLimits = Object.freeze({
  rowsPerTable: 100_000,
  totalRows: 500_000,
  metadataBytes: 256 * 1024 * 1024,
});
/** Share of a limit at which operators are told about it. */
export const OWNER_STATE_WARN_PERCENT = 70;
/**
 * Boot admits what a running server accepted. Rows rebuilt from SQL can measure slightly
 * more than before the restart, so only a multiple of a limit, which no accepted state
 * reaches, refuses to load.
 */
export const BOOT_LIMIT_FACTOR = 2;

/** Used share of one limit. `table` is set for the per-table row limit. */
export interface OwnerStateUse {
  readonly measure: 'table_rows' | 'total_rows' | 'bytes';
  readonly table?: OwnedTableName;
  readonly used: number;
  readonly limit: number;
}

function* uses(usage: StateMetadataUsage, limits: OwnerStateLimits): Generator<OwnerStateUse> {
  for (const [table, used] of Object.entries(usage.tables) as Array<[OwnedTableName, number]>)
    yield { measure: 'table_rows', table, used, limit: limits.rowsPerTable };
  yield { measure: 'total_rows', used: usage.rows, limit: limits.totalRows };
  yield { measure: 'bytes', used: usage.metadataBytes, limit: limits.metadataBytes };
}

const PROJECT_ADVICE = 'Delete project files, changelog entries or whole projects that are no longer needed.';
const HISTORY_ADVICE = 'Shorten the inactive history period under Settings, Data retention.';
const AGED_ADVICE = 'Entries leave 90 days after their last use.';
/** What an operator can do about a table, by the start of its name. */
const ADVICE: ReadonlyArray<readonly [prefix: string, advice: string]> = [
  ['coordProject', PROJECT_ADVICE],
  ['board', 'Archive or delete old board cards, or delete projects that are no longer needed.'],
  ['sharedMemories', 'Delete shared memories that are no longer needed.'],
  ['mcpMemories', 'Delete memories that are no longer needed.'],
  ['skill', 'Delete skills that are no longer needed.'],
  ['claudeArtifacts', 'Delete Claude subagents, commands or output styles that are no longer needed.'],
  ['authPayloads', 'Delete provider accounts that are no longer used.'],
  ['git', `${AGED_ADVICE} Release worktrees that are finished.`],
  ['agentTransfers', `${AGED_ADVICE} Delete transfers that are no longer needed.`],
  ['workflow', 'Workflow runs are kept. Report this so their history can be moved out of memory.'],
  ['feedback', 'Feedback is kept. Report this so its history can be moved out of memory.'],
  ['agentScope', HISTORY_ADVICE],
  ['agent', HISTORY_ADVICE],
  ['chatty', HISTORY_ADVICE],
  ['hostDaemon', HISTORY_ADVICE],
];
function advice(table: string): string {
  return ADVICE.find(([prefix]) => table.startsWith(prefix))?.[1] ??
    'Report this with the numbers shown here.';
}

const number = (value: number) => value.toLocaleString('en-US');
const size = (bytes: number) => bytes < 1_048_576 ? `${number(bytes)} bytes` : `${number(Math.round(bytes / 1_048_576))} MiB`;
/** The three fullest tables. */
const largest = (amounts: ReadonlyArray<readonly [OwnedTableName, number]>) =>
  [...amounts].sort((a, b) => b[1] - a[1]).filter(([, amount]) => amount > 0).slice(0, 3);

function describe(use: OwnerStateUse, snapshot: OwnerStateSnapshot): string {
  if (use.table)
    return `${number(use.used)} of ${number(use.limit)} rows in ${stateTableName(use.table)}. ${advice(use.table)}`;
  const [amounts, format, what] = use.measure === 'bytes'
    ? [snapshot.bytesByTable(), size, 'server memory for records'] as const
    : [Object.entries(snapshot.metadataUsage.tables) as Array<[OwnedTableName, number]>, number, 'rows in all tables'] as const;
  const top = largest(amounts);
  return `${format(use.used)} of ${format(use.limit)} ${what}` +
    (top.length ? `, mostly ${top.map(([table, amount]) => `${stateTableName(table)} (${format(amount)})`).join(', ')}. ${advice(top[0]![0])}` : '.');
}

/** A change was refused because the server keeps all current records in memory and a limit is reached. */
export class OwnerStateLimitError extends ApiError {
  constructor(use: OwnerStateUse, snapshot: OwnerStateSnapshot) {
    const name = use.measure === 'bytes' ? 'metadata byte limit' : use.table ? `row limit for ${use.table}` : 'total row limit';
    super(`Owner state exceeds ${name}: ${describe(use, snapshot)}`, {
      status: 507,
      code: 'owner_state_limit',
      extra: { measure: use.measure, table: use.table ? stateTableName(use.table) : null, used: use.used, limit: use.limit },
    });
  }
}

/**
 * The one limit rule. A change is refused when it raises a measure that is over its limit, so
 * a full server still accepts everything that removes or replaces. Without `base` (boot) the
 * limits count `BOOT_LIMIT_FACTOR` times.
 */
export function assertOwnerStateLimits(snapshot: OwnerStateSnapshot, limits: OwnerStateLimits, base?: OwnerStateSnapshot): void {
  const before = base && [...uses(base.metadataUsage, limits)];
  let index = 0;
  for (const use of uses(snapshot.metadataUsage, limits)) {
    const previous = before?.[index++];
    const over = previous ? use.used > use.limit && use.used > previous.used : use.used > use.limit * BOOT_LIMIT_FACTOR;
    if (over) throw new OwnerStateLimitError(use, snapshot);
  }
}

export interface OwnerStateWarning {
  readonly id: string;
  readonly percent: number;
  readonly text: string;
}
/** Every limit that is at least 70 % used, fullest first. */
export function ownerStateWarnings(snapshot: OwnerStateSnapshot, limits: OwnerStateLimits): OwnerStateWarning[] {
  return [...uses(snapshot.metadataUsage, limits)]
    .filter((use) => use.used * 100 >= use.limit * OWNER_STATE_WARN_PERCENT)
    .map((use) => {
      const percent = Math.floor((use.used * 100) / use.limit);
      return { id: use.table ?? use.measure, percent, text: `${percent} % used: ${describe(use, snapshot)}` };
    })
    .sort((a, b) => b.percent - a.percent);
}

/**
 * Logs each limit once at 70 % and again per further 10 %, and starts over after it fell
 * below 60 %. Runs on each commit, so it only compares cached counts until one is reached.
 */
export function watchOwnerStateLimits(
  store: { snapshot(): OwnerStateSnapshot; limits: OwnerStateLimits; subscribe(listener: (snapshot: OwnerStateSnapshot) => void): () => void },
  warn: (warning: OwnerStateWarning) => void,
): () => void {
  const reported = new Map<string, number>();
  const check = (snapshot: OwnerStateSnapshot) => {
    for (const use of uses(snapshot.metadataUsage, store.limits)) {
      const step = Math.floor((use.used * 10) / use.limit), id = use.table ?? use.measure, last = reported.get(id);
      if (step >= OWNER_STATE_WARN_PERCENT / 10 && step > (last ?? 0)) {
        reported.set(id, step);
        for (const warning of ownerStateWarnings(snapshot, store.limits)) if (warning.id === id) warn(warning);
      } else if (last !== undefined && step < OWNER_STATE_WARN_PERCENT / 10 - 1) reported.delete(id);
    }
  };
  check(store.snapshot());
  return store.subscribe(check);
}
