import { prepareOwned, statusOwned, completeOwned } from './host-spawn-owned.js';
import { z } from 'zod';
import type { RouteContext } from '../routes/index.js';
import { hostSpawns } from '../db/schema.js';
import { ForbiddenError, ValidationError } from '../http/errors.js';
import { decrypt } from '../security/secret-box.js';
import { SettingsService } from './settings.js';
import { type InstallerInfo } from './host-management.js';
import { daemonSettingsSchema } from './host-daemon/policy.js';
import { normalizeSecretScope, parseSecretScope, scopeCoversEntry, type SecretScope } from './secret-scope.js';

export const HOST_SPAWN_ENABLED_KEY = 'host_spawn_enabled';
const engine = z.enum(['codex', 'claude', 'grok', 'kimi']);
const daemon = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('none') }).strict(),
  z.object({ mode: z.literal('permanent'), username: daemonSettingsSchema.shape.username.removeDefault(),
    default_cwd: z.string().max(1024).regex(/^\/[^\0]*$/) }).strict(),
  z.object({ mode: z.literal('timed'), username: daemonSettingsSchema.shape.username.removeDefault(),
    default_cwd: z.string().max(1024).regex(/^\/[^\0]*$/),
    duration_minutes: z.number().int().min(1).max(10080) }).strict(),
]);
export const hostSpawnSchema = z.object({
  fqdn: z.string().trim().toLowerCase().min(1).max(255)
    .refine(v => v.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)), 'Use a valid hostname or FQDN'),
  engines: z.array(engine).min(1).max(engine.options.length).transform(v => [...new Set(v)].sort()),
  secure: z.boolean().default(true),
  client_message_id: z.guid(),
  daemon: daemon.default({ mode: 'none' }),
  // Optional with no default: the request hash keys idempotent retries, so a
  // default would change the hash of a retry made before this field existed.
  secret_scope: z.array(z.string()).nullable().optional(),
}).strict();
export const hostSpawnStatusSchema = z.object({
  operation_id: z.guid(),
  renew_installer: z.boolean().default(false),
  client_message_id: z.guid().optional(),
}).strict().refine(v => !v.renew_installer || !!v.client_message_id, {
  message: 'Installer renewal requires a stable client_message_id',
});

/**
 * The secret scope a spawned host starts with (`secret-scope.ts`). A source
 * host that is itself restricted passes its scope on when none is requested,
 * and may never create a host that sees more than it does. `undefined` leaves
 * the new host unrestricted (the column default).
 */
export function spawnSecretScope(requested: readonly string[] | null | undefined, sourceScope: unknown): SecretScope | undefined {
  const source = parseSecretScope(sourceScope);
  if (requested === undefined) return source === null ? undefined : source;
  const scope = normalizeSecretScope(requested === null ? null : [...requested], 'secret_scope');
  if (source !== null) {
    if (scope === null)
      throw new ForbiddenError('This host has a secret scope and cannot create an unrestricted host', 'secret_scope_wider_than_source');
    const wider = scope.filter((entry) => !scopeCoversEntry(source, entry));
    if (wider.length > 0)
      throw new ForbiddenError(`secret_scope entries outside this host's own scope: ${wider.join(', ')}`, 'secret_scope_wider_than_source');
  }
  return scope;
}

export class HostSpawnService {
  constructor(private ctx: RouteContext) {}
  async enabled() { return new SettingsService(this.ctx.db).getFlag(HOST_SPAWN_ENABLED_KEY); }
  async prepare(raw: unknown, sourceHostId: number) {
    const parsed = hostSpawnSchema.safeParse(raw);
    if (!parsed.success) throw new ValidationError(parsed.error.message);
    const input = parsed.data;
    return prepareOwned(this.ctx, this, input, sourceHostId);
  }
  response(row: typeof hostSpawns.$inferSelect, deadlineExpired = false) {
    const installer = JSON.parse(decrypt(row.installerEnc, this.ctx.keyring)) as InstallerInfo;
    const daemon = row.request.daemon;
    return { operation_id: row.id, host_id: row.targetHostId, fqdn: row.request.fqdn,
      engines: row.request.engines, secure: row.request.secure,
      // The requested scope as stored on the host; an inherited one is not echoed.
      ...(row.request.secret_scope !== undefined ? { secret_scope: normalizeSecretScope(row.request.secret_scope) } : {}), installer,
      daemon, setup_script: hostSpawnSetupScript(installer.url, daemon, deadlineExpired), setup_steps: deadlineExpired
        ? ["Run the installer to repair the existing installation. The expired daemon remains disabled."]
        : daemon.mode === 'none'
        ? ['Run installer.command on the target host over SSH. No agent is started.']
        : [`Run installer.command on Linux/systemd as ${daemon.username} (the user and working directory must already exist).`,
          'Install the system service as root with cxx daemon install, using the signed config paths of that user.',
          'Wait for host_spawn_status to report daemon_connected; then use agent_spawn for a separate task.'],
    };
  }
  async status(raw: unknown, sourceHostId: number) {
    const parsed = hostSpawnStatusSchema.safeParse(raw);
    if (!parsed.success) throw new ValidationError(parsed.error.message);
    const input = parsed.data;
    return statusOwned(this.ctx, this, input, sourceHostId);
  }
  async complete(targetHostId: number) {
    return completeOwned(this.ctx, targetHostId);
  }
}

export function hostSpawnCompletionScript(): string {
  return `  # Match cxx's IPv4-first transport so the completion uses the bound source IP.
  if ! curl $CURL_INSECURE_FLAG -4 -fsS --retry 2 --connect-timeout 10 --max-time 30 -X POST -H "X-API-Key: $HOST_API_KEY" "$BASE_URL/host/spawn/setup-complete" >"$STEP_LOG" 2>&1; then
    curl $CURL_INSECURE_FLAG -fsS --retry 2 --connect-timeout 10 --max-time 30 -X POST -H "X-API-Key: $HOST_API_KEY" "$BASE_URL/host/spawn/setup-complete" >/dev/null
  fi`;
}

function quote(value: string) { return "'" + value.replace(/'/g, "'\\''") + "'"; }
export function hostSpawnSetupScript(url: string, daemon: z.infer<typeof hostSpawnSchema>['daemon'], deadlineExpired = false): string {
  const argumentGuard = `for arg in "$@"; do
  case "$arg" in -h|--help) printf '%s\\n' 'Usage: host-setup [--help]' 'Installs the managed host and configured daemon. Run without arguments to continue.'; exit 0 ;; esac
done
[ "$#" -eq 0 ] || { echo 'Unsupported host-setup arguments; use --help for usage' >&2; exit 2; }
`;
  const download = `setup_file=$(mktemp)
trap 'rm -f "$setup_file"' EXIT HUP INT TERM
curl -fsSL ${quote(url)} -o "$setup_file"
`;
  if (daemon.mode === 'none') return '#!/bin/sh\nset -eu\n' + argumentGuard + download + 'sh "$setup_file"\n';
  return `#!/bin/sh
set -eu
${argumentGuard}[ "$(id -u)" = "0" ] || { echo 'Daemon setup requires root' >&2; exit 1; }
command -v systemctl >/dev/null || { echo 'Daemon setup requires systemctl; use a systemd host or daemon mode none' >&2; exit 1; }
service_user=${quote(daemon.username)}
service_home=$(getent passwd "$service_user" | cut -d: -f6)
[ -n "$service_home" ] || { echo "Service account $service_user not found; create the account first" >&2; exit 1; }
[ -d "$service_home" ] || { echo "Service home $service_home missing; create the account home first" >&2; exit 1; }
[ -d ${quote(daemon.default_cwd)} ] || { echo ${quote('Working directory missing; create ' + daemon.default_cwd + ' before daemon setup')} >&2; exit 1; }
${download}chown "$service_user" "$setup_file"
chmod 600 "$setup_file"
runuser -u "$service_user" -- env HOME="$service_home" XDG_CONFIG_HOME="$service_home/.config" BIN_DIR="$service_home/.local/bin" sh "$setup_file"
${deadlineExpired ? "echo 'cxx daemon: deadline expired; installation repaired, daemon remains disabled'" : `env HOME="$service_home" CDX_CONFIG_PATH="$service_home/.config/codex-orchestrator/cdx.json" CLX_CONFIG_PATH="$service_home/.config/codex-orchestrator/clx.json" CGX_CONFIG_PATH="$service_home/.config/codex-orchestrator/cgx.json" "$service_home/.local/bin/cxx" daemon install`}
`;
}
