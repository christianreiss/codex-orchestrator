import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * The installer is shell, so its contract is asserted by reading it. These are
 * the properties a fresh install silently depends on and that no other test
 * covers: a stack can build, start and look healthy while violating every one
 * of them, and the symptom shows up hours later as a crash-looping container or
 * a console permanently stuck on /setup.
 *
 * Retargeted from `bin/setup.sh`, which is now a shim that execs this script.
 */

const root = resolve(import.meta.dirname, '../../../..');
const install = readFileSync(resolve(root, 'bin/install.sh'), 'utf8');
const instanceCompose = readFileSync(resolve(root, 'bin/lib/instance-compose.sh'), 'utf8');
const shim = readFileSync(resolve(root, 'bin/setup.sh'), 'utf8');
const makefile = readFileSync(resolve(root, 'wrappers/Makefile'), 'utf8');
const compose = readFileSync(resolve(root, 'docker-compose.yml'), 'utf8');

describe('fresh-install setup contract', () => {
  it('keeps bin/setup.sh working as a shim', () => {
    expect(shim).toContain('install.sh');
    // Forwarding "$@" would silently accept flags that no longer exist.
    expect(shim).not.toContain('exec "$0"');
  });

  it('writes one generated runner secret under both names', () => {
    // The API and the runner authenticate to each other with this. Two
    // different values build fine and fail every request between them.
    expect(install).toContain('env_set AUTH_RUNNER_SHARED_SECRET "$shared"');
    expect(install).toContain('env_set RUNNER_SHARED_SECRET "$shared"');
    expect(install).toContain('differ; make them identical and re-run');
  });

  it('no longer writes the retired ADMIN_ACCESS_MODE', () => {
    expect(install).not.toContain('env_set ADMIN_ACCESS_MODE');
  });

  it('deletes the plaintext signing key only after the encrypted import', () => {
    expect(install.indexOf('node setup-signing-key.js')).toBeLessThan(
      install.indexOf('rm -f -- "$WRAPPER_PRIVATE_KEY"'),
    );
  });

  it('refuses to destroy a wrapper matrix it cannot rebuild', () => {
    // --force sets the old matrix aside. Doing that before confirming the
    // private key still exists would throw away the only working artifacts on
    // an installation whose key has already been imported and removed.
    const keyCheck = install.indexOf("this installation's plaintext signing key is gone");
    const destroy = install.indexOf('.superseded.');
    expect(keyCheck).toBeGreaterThan(-1);
    expect(destroy).toBeGreaterThan(-1);
    expect(keyCheck).toBeLessThan(destroy);
  });

  it('injects an installation public key without copying over tracked pubkey.pem', () => {
    expect(makefile).toContain('PUBLIC_KEY_FILE');
    expect(makefile).toContain('signing.buildPublicKeyB64');
    expect(install).not.toContain('make pubkey');
    // The key lives under DATA_ROOT, outside the repo, so the container build
    // has to mount it. Rewriting its path into /src resolves to nothing and the
    // Makefile silently falls back to the tracked CI key.
    expect(install).toContain('-v "$WRAPPER_KEY_DIR:/keys:ro"');
    expect(install).toContain('PUBLIC_KEY_FILE="/keys/');
    // Docker creates a missing bind-mount source as root, and the build runs as
    // the invoking user — which then cannot write its own output.
    const mkdirPublish = install.indexOf('mkdir -p "$publish_root"');
    const dockerRun = install.indexOf('docker run --rm');
    expect(mkdirPublish).toBeGreaterThan(-1);
    expect(mkdirPublish).toBeLessThan(dockerRun);
  });

  it('resolves the data root for steps reached through --only', () => {
    // `--only wrappers` skips step_dataroot, so an unresolved root would make
    // every path below it resolve against `/`.
    expect(install).toContain('require_data_root');
    expect(install).toContain('DATA_ROOT_RESOLVED="$ARG_DATA_ROOT"');
  });

  it('provisions the schema before the API opens a listener', () => {
    // API boot fails closed on a pending migration, so an empty database has to
    // be provisioned between the data tier and the app tier.
    expect(install).toContain('node migrate.js --init-schema');
    const steps = install.slice(install.indexOf('ALL_STEPS=('), install.indexOf(')', install.indexOf('ALL_STEPS=(')));
    expect(steps.indexOf('datatier')).toBeLessThan(steps.indexOf('schema'));
    expect(steps.indexOf('schema')).toBeLessThan(steps.indexOf('apptier'));
  });

  it('requires local and public readiness before printing READY', () => {
    expect(install).toContain('/readyz');
    expect(install).toContain('INCOMPLETE');
    expect(install.indexOf('run_checks')).toBeLessThan(install.lastIndexOf('READY'));
  });

  it('derives the data root from the public URL, so urls runs first', () => {
    const steps = install.slice(install.indexOf('ALL_STEPS=('), install.indexOf(')', install.indexOf('ALL_STEPS=(')));
    expect(steps.indexOf('urls')).toBeLessThan(steps.indexOf('dataroot'));
    expect(install).toContain('default_root="/var/docker_data/$domain"');
    // .env.example ships a placeholder DATA_ROOT that must not outrank it.
    expect(install).toContain('[[ -n "$current" && "$current" != *example.com* ]]');
  });

  it('no longer writes or prompts for the retired runner base URL', () => {
    expect(install).not.toContain('ask runner_url');
    expect(install).not.toContain('AUTH_RUNNER_CODEX_BASE_URL');
  });

  it('requires --tls in --non-interactive mode instead of defaulting to none', () => {
    expect(install).toContain('MISSING_INPUTS+=("TLS mode (--tls acme|file|selfsigned|none)")');
    expect(install).not.toMatch(/elif \(\( NON_INTERACTIVE \)\); then\n\s*mode="none"/);
  });

  it('reads the failing checks out of a 503 /readyz instead of calling it unreachable', () => {
    // `curl -f` discards the body of the 503 that carries the diagnosis.
    for (const call of [
      'fetch_url "$API_LOCAL/readyz" 30 any',
      'fetch_url "$API_LOCAL/readyz" 1 any',
    ]) {
      expect(install).toContain(call);
    }
    expect(install).toContain('report_readyz_failures "$status" warn');
    expect(install).toContain('printf \'        fix: %s\\n\' "$(remedy_for "$id")"');
    // owner_exists relies on the 401 after the claim, so it keeps -f.
    expect(install).toContain('fetch_url "$API_LOCAL/admin/setup/status" 1)');
  });

  it('has doctor name an untrusted proxy, from the env file and from the API log', () => {
    const doctor = install.slice(install.indexOf('cmd_doctor() {'), install.indexOf('cmd_print_env() {'));
    expect(doctor).toContain('(( ! USE_CADDY )) && [[ "$(env_get TRUST_X_FORWARDED || true)" != 1');
    expect(doctor).toContain('remedy_for forwarded_headers');
    expect(install).toMatch(/forwarded_headers\) printf '[^']*--proxy-cidrs/);
    // The two log lines doctor looks for are the ones the API writes.
    const plugin = readFileSync(resolve(root, 'api/src/http/plugins/client-ip.ts'), 'utf8');
    for (const line of ['Forwarded headers arrive from a peer that TRUSTED_PROXY_CIDRS does not list', 'X-Forwarded-For entry that is not an IP address']) {
      expect(doctor).toContain(line);
      expect(plugin).toContain(line);
    }
  });

  it('resets an owner password offline, never over HTTP, and always restarts what it stopped', () => {
    const body = install.slice(install.indexOf('cmd_reset_owner_password() {'), install.indexOf('\nmain() {'));
    expect(install).toContain('reset-owner-password) cmd_reset_owner_password ;;');
    // The API owns the accounts in memory: the tool runs with it stopped.
    expect(body).toContain('owner_cutover_prepare');
    expect(body).toContain('trap owner_cutover_resume_previous EXIT');
    expect(body).toContain('compose run --rm -T --no-deps api node reset-owner-password.js');
    // stdin, not an argument or an HTTP call.
    expect(body).toMatch(/printf '%s\\n' "\$password" \| compose run/);
    expect(body).not.toContain('curl');
    expect(body).not.toContain('API_LOCAL/admin');
    // Its own entry point only: nothing the server loads imports it.
    const source = resolve(root, 'api/src');
    const importers = (readdirSync(source, { recursive: true }) as string[])
      .filter((file) => file.endsWith('.ts') && /from '[./]*(ops\/)?reset-owner-password/.test(readFileSync(resolve(source, file), 'utf8')));
    expect(importers).toEqual([]);
  });

  it('recovers the API kill switch offline, never over HTTP, and always restarts what it stopped', () => {
    const body = install.slice(install.indexOf('cmd_api_traffic() {'), install.indexOf('\n# Owner password reset without email'));
    expect(install).toContain('api-traffic) cmd_api_traffic ;;');
    // The API caches the flag in its owner state: `on`/`off` write with it stopped.
    expect(body).toContain('owner_cutover_prepare');
    expect(body).toContain('trap owner_cutover_resume_previous EXIT');
    expect(body).toContain('compose run --rm -T --no-deps api node api-traffic.js "$action"');
    // `status` and the no-op check read without stopping anything, and come first.
    expect(body.indexOf('node api-traffic.js status')).toBeLessThan(body.indexOf('owner_cutover_prepare'));
    expect(body.indexOf('(( DRY_RUN ))')).toBeLessThan(body.indexOf('instance_compose_init'));
    // No HTTP route: sign-in itself is what the kill switch blocks.
    expect(body).not.toContain('API_LOCAL/admin');
    const source = resolve(root, 'api/src');
    const importers = (readdirSync(source, { recursive: true }) as string[])
      .filter((file) => file.endsWith('.ts') && /from '[./]*(ops\/)?api-traffic/.test(readFileSync(resolve(source, file), 'utf8')));
    expect(importers).toEqual([]);
    // It ships in the image beside reset-owner-password.js.
    const build = readFileSync(resolve(root, 'api/scripts/build.ts'), 'utf8');
    expect(build).toContain("outfile: resolve(dist, 'api-traffic.js')");
    expect(build).toMatch(/for \(const file of \[[^\]]*'api-traffic\.js'\]/);
  });

  it('validates the owner like the server does and surfaces its error message', () => {
    expect(install).toContain('username="${username,,}"');
    expect(install).toContain('^[a-z0-9._-]{3,64}$');
    expect(install).toContain('"message":"');
    expect(install).toContain('/admin/setup${C_OFF}');
  });

  it('exports the env file into compose rather than only naming it', () => {
    // Keys listed under `environment:` shadow `env_file:`, and their
    // `${VAR:-default}` interpolates from compose's own environment. Naming
    // ENV_FILE alone resolves AUTH_RUNNER_SHARED_SECRET to empty and mounts the
    // default DATA_ROOT.
    expect(install).toContain('instance_compose "$@"');
    expect(instanceCompose).toContain('ENV_FILE=$ENV_PATH');
    expect(instanceCompose).toContain('DATA_ROOT=$DATA_ROOT_RESOLVED');
    expect(compose).toContain('AUTH_RUNNER_SHARED_SECRET: ${AUTH_RUNNER_SHARED_SECRET:-}');
  });

  it('persists Caddy ACME state across container recreation', () => {
    // Without these the account key and every issued certificate die on
    // `docker compose down`, and a few redeploys hit Let's Encrypt's duplicate
    // limit.
    expect(compose).toContain('caddy_data:/data');
    expect(compose).toContain('caddy_config:/config');
    expect(compose).toMatch(/^volumes:/m);
  });

  it('keeps no client-certificate machinery', () => {
    expect(install).not.toMatch(/--mtls-/);
    expect(install).not.toContain('generate_client_cert');
    expect(compose).not.toContain('CADDY_MTLS_CA_FILE');
    expect(compose).not.toContain('admin-mtls.caddy');
  });
});
