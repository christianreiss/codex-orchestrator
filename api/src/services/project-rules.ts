/**
 * Validation for every project content type, shared by both project facades:
 * `HostProjectsService` (MCP) and `ProjectsService` / `ProjectContentService`
 * (console, Chatty, connectors).
 *
 * A rule never throws. It returns the normalized value, or every failing field
 * in order, so each facade can keep its own error shape: the console answers
 * one `ValidationError` naming the field (`consoleValidationError`), the MCP
 * facade a `Validation failed` error carrying a per-field map
 * (`hostValidationError`). This module imports neither facade.
 */
import { ValidationError } from '../http/errors.js';
import {
  STORED_NAME_TOO_LONG_MESSAGE,
  acceptFileBody,
  hasProjectFileBody,
  inferMimeType,
  storedNameTooLong,
  type ProjectFileEncoding,
} from './project-file-encoding.js';
import {
  isProjectFeedbackStatus,
  isProjectFeedbackType,
  projectFeedbackStatusList,
  projectFeedbackTypeList,
} from './project-feedback-types.js';

export interface ProjectFieldError {
  field: string;
  message: string;
}

export type ProjectRuleResult<T> = { ok: true; value: T } | { ok: false; errors: ProjectFieldError[] };

export const PROJECT_SLUG_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const STORED_NAME_RE = /^[^\0]+$/;
const ROSTER_MAX_CHARS = 65535;

const ok = <T>(value: T): ProjectRuleResult<T> => ({ ok: true, value });
const fail = <T>(field: string, message: string): ProjectRuleResult<T> => ({ ok: false, errors: [{ field, message }] });

/**
 * Text a caller typed. A string is trimmed; a number is accepted as its digits,
 * because the MCP facade always accepted one and REST callers send ids that
 * way; anything else (an object, a boolean) reads as nothing was sent.
 */
export function projectText(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if ((typeof value === 'number' && Number.isFinite(value)) || typeof value === 'bigint') return String(value).trim();
  return '';
}

/** An optional free-text field: null when absent, blank or a boolean. */
export function projectOptionalText(value: unknown): string | null {
  if (value === null || value === undefined || typeof value === 'boolean') return null;
  const s = String(value).trim();
  return s === '' ? null : s;
}

export function checkProjectSlug(value: unknown): ProjectRuleResult<string> {
  const slug = projectText(value);
  if (slug === '') return fail('slug', 'slug is required');
  if (!PROJECT_SLUG_PATTERN.test(slug)) return fail('slug', 'slug must match /^[A-Za-z0-9][A-Za-z0-9_-]*$/');
  return ok(slug);
}

/** The free-form `about` block: blank keys dropped, strings trimmed, null when empty. */
export function checkProjectAbout(value: unknown): ProjectRuleResult<Record<string, unknown> | null> {
  if (value === null || value === undefined) return ok(null);
  if (typeof value !== 'object' || Array.isArray(value)) return fail('about', 'about must be an object');
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (key.trim() === '') continue;
    if (entry === null || typeof entry === 'boolean' || typeof entry === 'number') out[key] = entry;
    else if (typeof entry === 'string') out[key] = entry.trim();
    else if (typeof entry === 'object') out[key] = entry;
  }
  return ok(Object.keys(out).length === 0 ? null : out);
}

export function checkProjectRoster(value: unknown): ProjectRuleResult<string> {
  const text = projectText(value);
  if (text.length > ROSTER_MAX_CHARS) {
    return fail('roster_markdown', 'roster_markdown must be 65535 characters or fewer');
  }
  return ok(text);
}

export function checkProjectNote(payload: Record<string, unknown>): ProjectRuleResult<{ header: string; body: string }> {
  const header = projectText(payload['header']);
  const body = projectText(payload['body']);
  const errors: ProjectFieldError[] = [];
  if (header === '') errors.push({ field: 'header', message: 'header is required' });
  if (body === '') errors.push({ field: 'body', message: 'body is required' });
  return errors.length > 0 ? { ok: false, errors } : ok({ header, body });
}

export function checkProjectTodo(payload: Record<string, unknown>): ProjectRuleResult<{ title: string; detail: string }> {
  const title = projectText(payload['title']);
  const detail = projectText(payload['detail']);
  if (title === '') return fail('title', 'title is required');
  return ok({ title, detail });
}

/** A project file path: slashes normalized, no empty or dot segments, bounded length. */
export function checkProjectStoredName(value: unknown): ProjectRuleResult<string> {
  const name = projectText(value);
  if (name === '') return fail('stored_name', 'stored_name is required');
  if (!STORED_NAME_RE.test(name)) return fail('stored_name', 'stored_name is invalid');
  const segments = name.replaceAll('\\', '/').split('/').filter((segment) => segment !== '');
  if (segments.length === 0) return fail('stored_name', 'stored_name is invalid');
  if (segments.some((segment) => segment === '.' || segment === '..')) {
    return fail('stored_name', 'stored_name cannot contain dot segments');
  }
  const joined = segments.join('/');
  if (storedNameTooLong(joined)) return fail('stored_name', STORED_NAME_TOO_LONG_MESSAGE);
  return ok(joined);
}

export interface ProjectFileInput {
  storedName: string;
  description: string | null;
  content: string;
  mimeType: string | null;
  encoding: ProjectFileEncoding;
  sha256: string;
}

/**
 * A file write. `name` and `text` are the REST aliases of `stored_name` and
 * `content`. The body passes the same gate (`acceptFileBody`) for every
 * writer, so a size limit cannot hold for one facade and not the other.
 */
export function checkProjectFile(payload: Record<string, unknown>): ProjectRuleResult<ProjectFileInput> {
  const name = checkProjectStoredName(payload['stored_name'] ?? payload['name']);
  if (!name.ok) return name;
  const content =
    typeof payload['content'] === 'string'
      ? payload['content']
      : typeof payload['text'] === 'string'
        ? payload['text']
        : undefined;
  if (!hasProjectFileBody(content, payload['encoding'])) return fail('content', 'content is required');
  const accepted = acceptFileBody(content, payload['encoding']);
  if (!accepted.ok) return fail(accepted.error.field, accepted.error.message);
  return ok({
    storedName: name.value,
    description: projectOptionalText(payload['description']),
    content: accepted.value.body,
    // An explicit mime type always wins; inference only fills a gap the
    // caller left, which is most of them.
    mimeType: projectOptionalText(payload['mime_type']) ?? inferMimeType(name.value),
    encoding: accepted.value.encoding,
    sha256: accepted.value.sha256,
  });
}

export function checkProjectFeedback(
  payload: Record<string, unknown>,
): ProjectRuleResult<{ type: string; title: string; body: string }> {
  const type = projectText(payload['type']).toLowerCase() || 'feature';
  const title = projectText(payload['title']);
  const body = projectText(payload['body']);
  const errors: ProjectFieldError[] = [];
  if (!isProjectFeedbackType(type)) errors.push({ field: 'type', message: `type must be one of: ${projectFeedbackTypeList()}` });
  if (title === '') errors.push({ field: 'title', message: 'title is required' });
  if (body === '') errors.push({ field: 'body', message: 'body is required' });
  return errors.length > 0 ? { ok: false, errors } : ok({ type, title, body });
}

/** Triage of an existing feedback item: only the fields sent, at least one. */
export function checkProjectFeedbackPatch(payload: Record<string, unknown>): ProjectRuleResult<Record<string, string>> {
  const patch: Record<string, string> = {};
  if (payload['status'] !== undefined) {
    const status = projectText(payload['status']).toLowerCase();
    if (!isProjectFeedbackStatus(status)) return fail('status', `status must be one of: ${projectFeedbackStatusList()}`);
    patch['status'] = status;
  }
  if (payload['type'] !== undefined) {
    const type = projectText(payload['type']).toLowerCase();
    if (!isProjectFeedbackType(type)) return fail('type', `type must be one of: ${projectFeedbackTypeList()}`);
    patch['type'] = type;
  }
  for (const field of ['title', 'body'] as const) {
    if (payload[field] === undefined) continue;
    const text = projectText(payload[field]);
    if (text === '') return fail(field, `${field} cannot be blank`);
    patch[field] = text;
  }
  if (Object.keys(patch).length === 0) return fail('status', 'nothing to update: pass status, type, title or body');
  return ok(patch);
}

/**
 * The console's error: one message (every failing field, joined) and the first
 * field as `param`. `exposeParam` also puts `param` in the body of the
 * standard envelope, which the file routes have always done.
 */
export function consoleValidationError(errors: ProjectFieldError[], options: { exposeParam?: boolean } = {}): ValidationError {
  const param = errors[0]!.field;
  const message = errors.map((error) => error.message).join('; ');
  return new ValidationError(message, options.exposeParam ? { param, extra: { param } } : { param });
}

/** The MCP facade's error: `Validation failed` and every message per field. */
export function hostValidationError(errors: ProjectFieldError[]): ValidationError {
  const map: Record<string, string[]> = {};
  for (const error of errors) (map[error.field] ??= []).push(error.message);
  return new ValidationError('Validation failed', { extra: { errors: map } });
}

/** The value of a passing rule, or the console's error for a failing one. */
export function consoleValue<T>(result: ProjectRuleResult<T>, options: { exposeParam?: boolean } = {}): T {
  if (!result.ok) throw consoleValidationError(result.errors, options);
  return result.value;
}

/** The value of a passing rule, or the MCP facade's error for a failing one. */
export function hostValue<T>(result: ProjectRuleResult<T>): T {
  if (!result.ok) throw hostValidationError(result.errors);
  return result.value;
}
