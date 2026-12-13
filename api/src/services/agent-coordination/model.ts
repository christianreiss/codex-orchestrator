import { posix } from 'node:path';
import { isIP } from 'node:net';
import { z } from 'zod';
import { readWorkspace } from '../agent-messaging/workspace.js';
import { sha256Hex } from '../../security/hash.js';

const absolute = z
  .string()
  .min(1)
  .max(1024)
  .refine(
    (v) => v.startsWith('/') && !v.includes('\0') && !v.split('/').includes('..'),
    'Canonical absolute path required',
  )
  .transform((v) => posix.normalize(v).replace(/\/+$/, '') || '/');
// `fqdn` is the compatibility field name; a remote target may also be a
// single-label hostname or IP literal. Canonicalize text only, never resolve
// DNS aliases (doing so would silently change which resource was reserved).
const remoteTarget = z.string().trim().toLowerCase().transform(v => v.replace(/\.$/, ''))
  .pipe(z.string().min(1).max(253).refine(v =>
    isIP(v) !== 0 || (!/^[\d.]+$/.test(v) && /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/.test(v)),
  'Expected a hostname or an unbracketed IP address'))
  .transform(v => isIP(v) === 6 ? new URL(`http://[${v}]/`).hostname.slice(1, -1) : v);
// Native MCP schemas expose one flattened resource object with every kind's
// fields, so an unrecognized key names what this kind accepts and which
// selector to use instead. fqdn is deliberately not resolved to a managed host:
// claims are exclusion locks and keep one canonical identity (host_id).
const resourceKeys = (kind: string, accepted: string): { error: z.ZodErrorMap } => ({
  error: (issue) => {
    if (issue.code !== z.ZodIssueCode.unrecognized_keys) return undefined;
    const hint = kind === 'remote'
      ? issue.keys.includes('host_id') ? ' host_id selects a managed fleet host with kind path, git or service.' : ''
      : issue.keys.includes('fqdn') ? " Select the managed fleet host with host_id (omit it for this session's host); fqdn belongs only to kind remote, for an unmanaged SSH target." : '';
    return { message: `Unrecognized key(s) in object: ${issue.keys.map((key) => `'${key}'`).join(', ')}. kind ${kind} accepts ${accepted}.${hint}` };
  },
});
export const resourceSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('remote'),
      fqdn: remoteTarget,
      service: z.string().trim().min(1).max(255),
    }, resourceKeys('remote', 'fqdn and service'))
    .strict(),
  z.object({ kind: z.literal('path'), host_id: z.number().int().positive(), path: absolute }, resourceKeys('path', 'host_id and path')).strict(),
  z
    .object({
      kind: z.literal('git'),
      host_id: z.number().int().positive(),
      common_dir: absolute,
      // Native MCP schemas expose the union of resource fields. Accept a
      // redundant path for compatibility; Git identity remains common_dir/branch.
      path: absolute.optional(),
      branch: z.string().min(1).max(255).optional(),
    }, resourceKeys('git', 'host_id, common_dir, optional branch and optional path'))
    .strict(),
  z
    .object({
      kind: z.literal('service'),
      host_id: z.number().int().positive(),
      service: z.string().trim().min(1).max(255),
    }, resourceKeys('service', 'host_id and service'))
    .strict(),
]);
export type Resource = z.infer<typeof resourceSchema>;
export function overlaps(a: Resource, b: Resource): boolean {
  if (a.kind === 'remote' || b.kind === 'remote')
    return (
      a.kind === 'remote' &&
      b.kind === 'remote' &&
      a.fqdn === b.fqdn &&
      (a.service === b.service || a.service === '*' || b.service === '*')
    );
  if (a.host_id !== b.host_id || a.kind !== b.kind) return false;
  if (a.kind === 'path' && b.kind === 'path')
    return (
      a.path === b.path ||
      a.path.startsWith(b.path === '/' ? '/' : b.path + '/') ||
      b.path.startsWith(a.path === '/' ? '/' : a.path + '/')
    );
  if (a.kind === 'git' && b.kind === 'git')
    return a.common_dir === b.common_dir && (!a.branch || !b.branch || a.branch === b.branch);
  return (
    a.kind === 'service' &&
    b.kind === 'service' &&
    (a.service === b.service || a.service === '*' || b.service === '*')
  );
}
/** Whether holding `a` already includes all of `b` (path descendants, branch-less Git, `*` service). */
export function covers(a: Resource, b: Resource): boolean {
  if (a.kind === 'remote' || b.kind === 'remote')
    return a.kind === 'remote' && b.kind === 'remote' && a.fqdn === b.fqdn && (a.service === b.service || a.service === '*');
  if (a.host_id !== b.host_id || a.kind !== b.kind) return false;
  if (a.kind === 'path' && b.kind === 'path')
    return a.path === b.path || b.path.startsWith(a.path === '/' ? '/' : a.path + '/');
  if (a.kind === 'git' && b.kind === 'git') return a.common_dir === b.common_dir && (!a.branch || a.branch === b.branch);
  return a.kind === 'service' && b.kind === 'service' && (a.service === b.service || a.service === '*');
}
/**
 * Claims queue in arrival order: `created_at`, then `id` as a deterministic
 * tiebreak. A new claim is behind every claim that already exists.
 */
export function claimArrivalOrder(
  a: { createdAt: string; id: string },
  b: { createdAt: string; id: string },
): number {
  return Date.parse(a.createdAt) - Date.parse(b.createdAt) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}
/**
 * A waiting claim ahead in the queue blocks a later claim, except where the
 * later claim only re-enters resources its own session already holds: the
 * earlier waiter is queued behind that holder anyway, and refusing the holder's
 * nested claim would deadlock it against its own grant.
 */
export function waiterBlocks(subject: Resource[], waiter: Resource[], held: Resource[]): boolean {
  const contested = subject.filter((resource) => waiter.some((other) => overlaps(resource, other)));
  return contested.length > 0 && !contested.every((resource) => held.some((grant) => covers(grant, resource)));
}
export function repositoryIdentity(session: { hostId: number; cwd: string; workspace: unknown }): string {
  const w = readWorkspace(session.workspace);
  return w?.repository_key
    ? `repo:${w.repository_key}`
    : `local:${session.hostId}:${sha256Hex(w?.git_common_dir ?? w?.cwd ?? session.cwd)}`;
}
/** Project room key of a repository identity: its bound project slug, else the identity itself. */
export function projectScopeKey(identity: string, binding?: { projectSlug: string } | null): string {
  return binding ? `project:${binding.projectSlug}` : identity;
}
type ContextRoom = { kind: string; id: string; members?: unknown; next_member_offset?: unknown };
type ContextClaim = { session_id?: unknown; scope_ids?: string[] };
/**
 * Compact acknowledgement for `context/update`. The full snapshot of a busy host
 * (host room with every member, every fleet claim) can exceed a client's output
 * limit. The acknowledgement keeps the workspace, the repository key, room headers and
 * only the claims this session owns or that belong to a session in one of its
 * non-host (repository/project) rooms. `context/get` stays the complete read.
 */
export function compactContextAck<T extends { rooms: ContextRoom[]; claims: ContextClaim[] }>(
  full: T,
  session: { id: string; hostId: number; cwd: string; workspace: unknown },
) {
  const { rooms, claims, ...rest } = full;
  const own = new Set(rooms.filter((r) => r.kind !== 'host').map((r) => r.id));
  const relevant = claims.filter(
    (c) => c.session_id === session.id || (c.scope_ids ?? []).some((id) => own.has(id)),
  );
  return {
    ...rest,
    repository_key: repositoryIdentity(session),
    rooms: rooms.map(({ members: _members, next_member_offset: _next, ...room }) => room) as Array<
      Omit<T['rooms'][number], 'members' | 'next_member_offset'>
    >,
    claims: relevant as T['claims'],
    claims_total: claims.length,
    claims_omitted: claims.length - relevant.length,
    detail: 'agent_context_get returns every room member and all visible claims',
  };
}
export const acquireSchema = z
  .object({
    client_request_id: z.guid(),
    purpose: z.string().trim().min(1).max(1000),
    resources: z.array(resourceSchema).min(1).max(64),
  })
  .strict();
/** Local targets inherit only the authenticated caller's host, never a payload hint. */
export function parseAcquireForHost(input: unknown, hostId: number) {
  z.number().int().positive().parse(hostId);
  if (!input || typeof input !== 'object' || Array.isArray(input)) return acquireSchema.parse(input);
  const body = input as Record<string, unknown>;
  if (!Array.isArray(body.resources)) return acquireSchema.parse(input);
  return acquireSchema.parse({
    ...body,
    resources: body.resources.map((value: unknown) => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
      const resource = value as Record<string, unknown>;
      return ['path', 'git', 'service'].includes(String(resource.kind)) && resource.host_id === undefined
        ? { ...resource, host_id: hostId }
        : resource;
    }),
  });
}
export const claimStatusSchema = z
  .object({
    claim_id: z.guid(),
    renew: z.boolean().optional(),
    response: z.enum(['wait', 'isolate']).optional(),
  })
  .strict();
export const roomReadSchema = z
  .object({
    scope_id: z.guid(),
    after: z.number().int().nonnegative().optional(),
    before: z.number().int().positive().optional(),
    limit: z.number().int().min(1).max(100).default(50),
    member_offset: z.number().int().nonnegative().default(0),
  })
  .strict()
  .refine((v) => v.after === undefined || v.before === undefined, 'Use before or after');
export const roomSendSchema = z
  .object({
    scope_id: z.guid(),
    content: z.string().trim().min(1).max(30000),
    client_request_id: z.guid(),
  })
  .strict();
export const CLAIM_SECONDS = 60;
export const NEGOTIATION_SECONDS = 120;
