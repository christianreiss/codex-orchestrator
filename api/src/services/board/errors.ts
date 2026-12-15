import { ApiError } from '../../http/errors.js';

/**
 * Structured board errors. Every refusal has a stable `code`, an English
 * `message`, and where it helps `field_errors` (field, reason, next step),
 * the affected ids, `retryable` and `retry_after` in seconds. The HTTP routes
 * render it through the envelope; MCP returns the same JSON as a tool error.
 *
 * Replay errors keep the existing executor codes: `command_id_conflict` (409)
 * for a request id reused with another payload, `command_result_expired` (410)
 * once a receipt's result has been purged.
 */
export const BOARD_ERROR_STATUS = {
  validation_failed: 422,
  forbidden: 403,
  not_found: 404,
  transition_not_allowed: 422,
  precondition_failed: 422,
  version_conflict: 409,
  claim_required: 409,
  claim_busy: 409,
  claim_expired: 409,
  claim_invalid: 409,
  request_id_required: 400,
  cursor_expired: 410,
  cursor_invalid: 400,
  batch_failed: 422,
  payload_too_large: 413,
  board_disabled: 503,
  board_identity_required: 409,
  unknown_board_op: 404,
} as const;
export type BoardErrorCode = keyof typeof BOARD_ERROR_STATUS;

export type FieldReason =
  | 'required'
  | 'format'
  | 'max'
  | 'min'
  | 'missing_evidence'
  | 'not_member'
  | 'invalid_point'
  | 'locked';

export interface FieldError {
  field: string;
  reason: FieldReason;
  message: string;
  next_step?: string;
}

export interface BoardErrorBody {
  code: BoardErrorCode;
  message: string;
  field_errors?: FieldError[];
  ids?: string[];
  retryable: boolean;
  retry_after?: number;
  details?: Record<string, unknown>;
}

export interface BoardErrorOptions {
  fieldErrors?: FieldError[];
  ids?: string[];
  retryable?: boolean;
  retryAfter?: number;
  details?: Record<string, unknown>;
}

export class BoardError extends ApiError {
  readonly boardCode: BoardErrorCode;
  readonly fieldErrors?: FieldError[];
  readonly ids?: string[];
  readonly retryable: boolean;
  readonly retryAfter?: number;
  readonly details?: Record<string, unknown>;
  constructor(code: BoardErrorCode, message: string, options: BoardErrorOptions = {}) {
    const extra: Record<string, unknown> = { retryable: options.retryable ?? false };
    if (options.fieldErrors?.length) extra.field_errors = options.fieldErrors;
    if (options.ids?.length) extra.ids = options.ids;
    if (options.retryAfter !== undefined) extra.retry_after = options.retryAfter;
    if (options.details) extra.details = options.details;
    super(message, {
      status: BOARD_ERROR_STATUS[code],
      code,
      type: 'board_error',
      extra,
      ...(options.retryAfter !== undefined ? { headers: { 'Retry-After': String(options.retryAfter) } } : {}),
    });
    this.boardCode = code;
    this.fieldErrors = options.fieldErrors;
    this.ids = options.ids;
    this.retryable = options.retryable ?? false;
    this.retryAfter = options.retryAfter;
    this.details = options.details;
  }
  body(): BoardErrorBody {
    const body: BoardErrorBody = { code: this.boardCode, message: this.message, retryable: this.retryable };
    if (this.fieldErrors?.length) body.field_errors = this.fieldErrors;
    if (this.ids?.length) body.ids = this.ids;
    if (this.retryAfter !== undefined) body.retry_after = this.retryAfter;
    if (this.details) body.details = this.details;
    return body;
  }
}

export const fieldError = (
  field: string,
  reason: FieldReason,
  message: string,
  next_step?: string,
): FieldError => (next_step ? { field, reason, message, next_step } : { field, reason, message });

export const validation = (fieldErrors: FieldError[], message = 'The input is incomplete or invalid.', ids?: string[]) =>
  new BoardError('validation_failed', message, { fieldErrors, ids });

export const forbidden = (message: string, ids?: string[]) => new BoardError('forbidden', message, { ids });

export const notFound = (what: string, id?: string | number) =>
  new BoardError('not_found', `${what} was not found.`, { ids: id === undefined ? undefined : [String(id)] });

/** The body of any error a board call can raise: board errors as they are, others as their API code. */
export function toBoardErrorBody(error: unknown): BoardErrorBody | Record<string, unknown> {
  if (error instanceof BoardError) return error.body();
  if (error instanceof ApiError)
    return { code: error.code, message: error.message, retryable: error.status >= 500, ...(error.extra ?? {}) };
  return { code: 'internal', message: 'Internal error. Retry, or tell the operator.', retryable: true };
}
