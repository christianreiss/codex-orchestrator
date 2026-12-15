/**
 * The shape of a board operation. One definition serves the MCP tool, the
 * console route and the dry-run, so a later transport only reads this list.
 */
import type { Json } from '../../../control-plane/commands.js';
import type { OwnerRuntime } from '../../../control-plane/state/runtime.js';
import type { OwnerStateSnapshot } from '../../../control-plane/state/store.js';
import type { Database } from '../../../db/client.js';
import type { BoardCommand } from '../model.js';
import type { ViewContext } from '../views.js';
import type { ImportProgressSink } from '../import-progress.js';

/**
 * Which console route may call the op: `read` (`projects.read`),
 * `participate` (`projects.participate`) or `manage` (`projects.manage`).
 * Per-op role checks still apply inside; MCP callers act as agents.
 */
export type OpTier = 'read' | 'participate' | 'manage';
/** Where the op is offered: as an MCP tool and a console op, or in the console only. */
export type OpSurface = 'mcp' | 'console';

export type JsonSchema = Record<string, unknown>;

export interface BoardDeps {
  readonly runtime: OwnerRuntime;
  /** Cold reads (bodies, history); writes go through owner commands only. */
  readonly db: Pick<Database, 'select'>;
}

export interface BoardReadContext extends ViewContext {
  readonly db: Pick<Database, 'select'>;
  readonly snapshot: OwnerStateSnapshot;
  /** Where a long read (the import preview) reports its steps; the transports publish them. */
  readonly progress?: ImportProgressSink;
}

interface OpBase {
  readonly name: string;
  readonly tier: OpTier;
  readonly surfaces: readonly OpSurface[];
  readonly title: string;
  readonly description: string;
  /** JSON Schema of the input, `additionalProperties: false`. Writes include request_id and dry_run. */
  readonly input: JsonSchema;
}

export interface BoardReadOp extends OpBase {
  readonly kind: 'read';
  run(context: BoardReadContext, input: Record<string, unknown>): Json | Promise<Json>;
}

export interface BoardWriteOp extends OpBase {
  readonly kind: 'write';
  /**
   * The whole write, inside one owner command. All validation happens here
   * against the draft (never inside a ctx.write callback), so a dry-run refuses
   * exactly what the real write refuses.
   */
  prepare(command: BoardCommand, input: Record<string, unknown>, deps: BoardDeps): Json | Promise<Json>;
}

export type BoardOp = BoardReadOp | BoardWriteOp;
