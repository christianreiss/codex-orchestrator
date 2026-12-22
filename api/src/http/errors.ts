/**
 * Domain error hierarchy. Routes throw these (or use reply.ok/fail); the
 * envelope plugin renders them in the right shape based on URL prefix.
 */

export class ApiError extends Error {
  public readonly status: number;
  public readonly code: string;
  public readonly type: string;
  public readonly param?: string;
  public readonly extra?: Record<string, unknown>;
  public readonly headers?: Record<string, string>;

  constructor(
    message: string,
    options: {
      status?: number;
      code?: string;
      type?: string;
      param?: string;
      extra?: Record<string, unknown>;
      headers?: Record<string, string>;
    } = {},
  ) {
    super(message);
    this.name = this.constructor.name;
    this.status = options.status ?? 400;
    this.code = options.code ?? 'error';
    this.type = options.type ?? 'api_error';
    this.param = options.param;
    this.extra = options.extra;
    this.headers = options.headers;
  }

  toJSON(): Record<string, unknown> {
    const out: Record<string, unknown> = {
      message: this.message,
      code: this.code,
      type: this.type,
    };
    if (this.param) out.param = this.param;
    if (this.extra) Object.assign(out, this.extra);
    return out;
  }
}

export class ValidationError extends ApiError {
  constructor(message: string, options: { param?: string; extra?: Record<string, unknown> } = {}) {
    super(message, { status: 422, code: 'validation_failed', type: 'invalid_request_error', ...options });
  }
}

/** Structured cause of a refused host render; the wrapper turns it into "needs X or newer". */
export function cliTooOld(engine: string, required: string, observed: string | undefined): Record<string, unknown> {
  return { reason: 'cli_too_old', engine, required_version: required, observed_version: observed ?? null };
}

export class UnauthorizedError extends ApiError {
  constructor(message = 'Unauthorized', code = 'unauthorized', extra?: Record<string, unknown>) {
    super(message, { status: 401, code, type: 'authentication_error', extra });
  }
}

export class ForbiddenError extends ApiError {
  constructor(message = 'Forbidden', code = 'forbidden', extra?: Record<string, unknown>) {
    super(message, { status: 403, code, type: 'permission_error', extra });
  }
}

export class NotFoundError extends ApiError {
  constructor(message = 'Not found', code = 'not_found', extra?: Record<string, unknown>) {
    super(message, { status: 404, code, type: 'not_found_error', extra });
  }
}

export class ConflictError extends ApiError {
  constructor(message = 'Conflict', code = 'conflict', extra?: Record<string, unknown>) {
    super(message, { status: 409, code, type: 'conflict_error', extra });
  }
}

export class LockedError extends ApiError {
  constructor(message = 'Locked', code = 'locked') {
    super(message, { status: 423, code, type: 'locked_error' });
  }
}

export class ServiceUnavailableError extends ApiError {
  constructor(message = 'Service unavailable', code = 'unavailable', extra?: Record<string, unknown>) {
    super(message, { status: 503, code, type: 'service_unavailable', ...(extra ? { extra } : {}) });
  }
}

/**
 * 400 for the first issue of a failed body parse. `param` is repeated in
 * `extra` because the standard envelope renders only `extra`; the OpenAI shape
 * renders `param` itself.
 */
export function badRequest(issue: { message?: string; path?: PropertyKey[] } | undefined): ApiError {
  const param = issue?.path?.length ? issue.path.join('.') : undefined;
  const message = issue?.message ?? 'Invalid request body';
  return new ApiError(param ? `${param}: ${message}` : message, {
    status: 400,
    code: 'invalid_request',
    type: 'invalid_request_error',
    param,
    extra: param ? { param } : undefined,
  });
}
