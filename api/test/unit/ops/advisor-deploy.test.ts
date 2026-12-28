import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = resolve(import.meta.dirname, '../../../..');
const helper = resolve(root, 'bin/lib/advisor-deploy.sh');

describe('advisor CA bind refresh on deploy', () => {
  it.each([0, 1])('recreates only an existing running advisor (%s)', (running) => {
    const output = execFileSync('bash', ['-c', `source "$1"; compose=(printf '%s\\n'); advisor_was_running=$2; advisor_deploy_refresh`, '--', helper, String(running)], {
      encoding: 'utf8', env: { ...process.env, ADVISOR_CA_BUNDLE: '/private/custom-ca.pem' },
    });
    expect(output.trim().split('\n').filter(Boolean)).toEqual(running
      ? ['--profile', 'advisor', 'up', '-d', '--no-deps', '--force-recreate', 'advisor'] : []);
  });
  it.each([
    [0, [], ['build']],
    [1, [], ['--profile', 'advisor', 'build']],
    [1, ['api'], ['--profile', 'advisor', 'build', 'api', 'advisor']],
    [1, ['api', 'advisor'], ['--profile', 'advisor', 'build', 'api', 'advisor']],
    [0, ['api'], ['build', 'api']],
  ] as const)('builds the advisor image before cutover when already running (%i, %j)', (running, services, expected) => {
    const deploy = readFileSync(resolve(root, 'scripts/deploy.sh'), 'utf8');
    const build = deploy.slice(deploy.indexOf('build_args=(build)'), deploy.indexOf('log "building compose services"'));
    const output = execFileSync('bash', ['-c', `advisor_was_running=$1; shift; services=("$@"); ${build}printf '%s\\n' "${'$'}{build_args[@]}"`, '--', String(running), ...services], { encoding: 'utf8' });
    expect(output.trim().split('\n')).toEqual(expected);
  });
  it.each([
    [['api', 'mysql'], [], ['up', '-d'], 0],
    [['api', 'browser', 'mysql'], [], ['up', '-d', 'api', 'mysql'], 1],
    [['api', 'browser', 'mysql'], ['api'], ['up', '-d', 'api'], 0],
  ] as const)('starts the browser apart from the release (%j, %j)', (all, services, expected, enabled) => {
    const deploy = readFileSync(resolve(root, 'scripts/deploy.sh'), 'utf8');
    const part = deploy.slice(deploy.indexOf('browser_enabled=0'), deploy.indexOf('[[ -z "$OWNER_CUTOVER_DIR" ]] || owner_cutover_phase replacement-started'));
    const output = execFileSync('bash', ['-euc', `config_services() { printf '%s\\n' $ALL; }; compose=(config_services); up_args=(up -d); services=("$@"); ${part}printf '%s\n' "${'$'}{up_args[@]}" "$browser_enabled"`, '--', ...services], { encoding: 'utf8', env: { ...process.env, ALL: all.join(' ') } });
    expect(output.trim().split('\n')).toEqual([...expected, String(enabled)]);
    // Its failure is a warning: the API is already live.
    expect(deploy).toMatch(/up -d --no-deps browser \\\n\s+\|\| log "WARNING/);
  });
  it('keeps custom bundle mounts and verified TLS and does not recreate the whole stack', () => {
    const compose = readFileSync(resolve(root, 'docker-compose.yml'), 'utf8');
    expect(compose).toContain('${ADVISOR_CA_BUNDLE:-/etc/ssl/certs/ca-certificates.crt}:/etc/ssl/certs/ca-certificates.crt:ro');
    expect(compose).toContain('SSL_CERT_FILE: /etc/ssl/certs/ca-certificates.crt');
    const deploy = readFileSync(resolve(root, 'scripts/deploy.sh'), 'utf8');
    expect(deploy).toContain('--profile \'*\' ps --status running -q advisor');
    expect(deploy.indexOf('advisor_deploy_refresh\n')).toBeGreaterThan(deploy.indexOf('"${compose[@]}" "${up_args[@]}"'));
    expect(readFileSync(helper, 'utf8')).not.toMatch(/insecure|NODE_TLS_REJECT_UNAUTHORIZED|CURL_INSECURE/);
  });
});
