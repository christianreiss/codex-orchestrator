import { afterEach, describe, expect, it } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import yaml from 'js-yaml';

const sourceRoot = resolve(import.meta.dirname, '../../../..');
const fixtures: string[] = [];

function fixture(source = sourceRoot) {
  const dir = mkdtempSync(join(tmpdir(), 'instance-cli-'));
  fixtures.push(dir);
  const repo = join(dir, 'checkout');
  // Tests replace scripts inside the fixture. Materialize sources even when
  // this suite is loaded from a dependency-testing checkout with symlinked paths.
  for (const path of ['bin', 'scripts', 'docker-compose.yml', 'wrappers/Makefile']) {
    cpSync(join(source, path), join(repo, path), { recursive: true, dereference: true });
  }
  writeFileSync(join(repo, '.gitignore'), '.env\n.env.local\n.orchestrator.lock\n');
  const data = join(dir, 'data');
  const envFile = `DATA_ROOT=${data}\nAUTH_ENCRYPTION_KEY=fixture-secret\nCOMPOSE_PROFILES=\n`;
  writeFileSync(join(repo, '.env'), envFile);
  const mock = join(dir, 'mock');
  cpSync(join(repo, 'bin/lib'), mock, { recursive: true });
  const docker = join(mock, 'docker');
  // Execute a mock, rather than checking source substrings: arguments,
  // environment, command ordering and real Git state are the contracts.
  writeFileSync(docker, `#!/usr/bin/env python3
import json, os, sys
a = sys.argv[1:]
with open(os.environ['MOCK_LOG'], 'a') as f:
    f.write(json.dumps({'args': a, 'env_file': os.environ.get('ENV_FILE'),
                        'data_root': os.environ.get('DATA_ROOT'),
                        'probe': os.environ.get('PROBE'),
                        'build_commit': os.environ.get('ORCHESTRATOR_BUILD_COMMIT'),
                        'build_dirty': os.environ.get('ORCHESTRATOR_BUILD_DIRTY')}) + '\\n')
if a == ['info']:
    sys.exit(int(os.environ.get('DAEMON_EXIT', '0')))
if 'prune' in a:
    sys.exit(int(os.environ.get('PRUNE_EXIT', '0')))
if a == ['compose', 'version']:
    sys.exit(0)
if 'config' in a and '--services' in a:
    print('api\\nmysql\\nauth-runner\\nmedia-worker\\nquota-cron')
    if 'caddy' in a: print('caddy')
    if 'browser' in a: print('browser')
elif 'config' in a and '--format' not in a:
    # Plain \`compose config\` prints YAML, project name first.
    print('name: codex-orchestrator\\nservices: {}')
elif 'config' in a:
    os.makedirs(os.environ['DATA_ROOT'] + '/store', exist_ok=True)
    # The fixture runs without root; its storage belongs to this test process.
    print(json.dumps({'name': 'codex-orchestrator', 'services': {'api': {'user': f'{os.getuid()}:{os.getgid()}', 'volumes': [{'target': '/app/storage',
            'source': os.environ['DATA_ROOT'] + '/store'}]}}}))
elif a[0] == 'inspect' and os.environ.get('CONTAINER_STATES'):
    print(json.loads(os.environ['CONTAINER_STATES'])[a[-1]])
elif 'ps' in a and '-q' in a and os.environ.get('CONTAINER_STATES'):
    if a[-1] in json.loads(os.environ['CONTAINER_STATES']): print(a[-1])
elif 'ps' in a and '-q' in a:
    if os.environ.get('EXISTING_API') and 'api' in a: print('previous-api')
    if os.environ.get('EXISTING_CADDY') and a[0]=='compose': print('existing-caddy')
elif 'ps' in a and '--format' in a:
    state = os.environ.get('SERVICE_STATE', 'running')
    rows = [{'Service': s, 'State': state, 'Health': os.environ.get('SERVICE_HEALTH', 'healthy')}
            for s in ['api', 'mysql', 'auth-runner', 'media-worker', 'quota-cron']]
    if os.environ.get('EXISTING_CADDY') or 'caddy' in a:
        rows.append({'Service': 'caddy', 'State': state, 'Health': ''})
    if os.environ.get('MISSING_SERVICE'): rows.pop(0)
    if os.environ.get('PS_ARRAY'): print(json.dumps(rows))
    else:
        for row in rows: print(json.dumps(row))
elif 'exec' in a and 'mysql' in a:
    if '--unbuffered' in a[-1]:
        for line in sys.stdin:
            if 'JSON_OBJECT' in line: print(json.dumps({'database': os.environ.get('DB_DATABASE','codex_auth'), 'tables': 0}), flush=True)
            elif 'DATE_FORMAT' in line: print('2026-10-24T00:00:00.000Z', flush=True)
        sys.exit(0)
    if 'information_schema.tables' in a[-1]: print('4096'); sys.exit(0)
    if 'mysqldump' in a[-1]: sys.exit(81)
elif 'exec' in a and 'node' in a and os.environ.get('REAL_NODE'):
    os.execvp('node', a[a.index('node'):])
elif 'exec' in a and 'api' in a:
    if os.environ.get('READY_EXIT'): sys.exit(int(os.environ['READY_EXIT']))
    print(json.dumps({'ok': not bool(os.environ.get('NOT_READY')),
                      'checks': [{'id': 'database', 'ok': not bool(os.environ.get('NOT_READY')), 'critical': True}]}))
elif 'run' in a and '/usr/bin/unshare' in a:
    if os.environ.get('NO_SANDBOX'):
        print('unshare: unshare failed: Operation not permitted', file=sys.stderr); sys.exit(1)
elif 'run' in a and 'api-traffic.js' in a:
    action = a[-1]
    if action == 'status':
        print(json.dumps({'ok': True, 'api_traffic': os.environ.get('TRAFFIC', 'on')}))
    elif os.environ.get('TRAFFIC_WRITE_FAILS'):
        print('Another control-plane owner holds the database', file=sys.stderr); sys.exit(1)
    else:
        print(json.dumps({'ok': True, 'api_traffic': action, 'changed': True}))
elif 'run' in a and 'reset-owner-password.js' in a:
    sys.stdin.read()
    print(json.dumps({'ok': True, 'username': 'ada'}, separators=(',', ':')))
elif 'up' in a:
    if os.environ.get('UP_FAILS_FOR') in a: sys.exit(1)
    sys.exit(int(os.environ.get('UP_EXIT', '0')))
`);
  chmodSync(docker, 0o755);
  // The installer stops below two CPUs, and nproc counts the CPU quota of the
  // cgroup a test runs in: the fixture's host has its own number.
  writeFileSync(join(mock, 'nproc'), '#!/bin/sh\necho 4\n');
  chmodSync(join(mock, 'nproc'), 0o755);
  const log = join(dir, 'docker.log');
  const env = { ...process.env, PATH: `${mock}:${process.env.PATH}`, MOCK_LOG: log,
    ENV_FILE: '', COMPOSE_PROFILES: '', ORCHESTRATOR_UPDATE_PHASE: '',
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' };
  function git(...args: string[]) {
    const r = spawnSync('git', ['-C', repo, ...args], { env, encoding: 'utf8' });
    expect(r.status, r.stderr).toBe(0);
    return r.stdout.trim();
  }
  git('init', '-b', 'main');
  git('add', 'bin', 'scripts', 'wrappers', 'docker-compose.yml', '.gitignore');
  git('commit', '-m', 'fixture');
  function run(args: string[], overrides: NodeJS.ProcessEnv = {}, timeout = 15000) {
    return spawnSync(join(repo, 'bin/orchestrator'), args,
      { cwd: dir, env: { ...env, ...overrides }, encoding: 'utf8', timeout });
  }
  function calls() {
    return existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map((s) =>
      JSON.parse(s) as { args: string[]; env_file: string; data_root: string; probe?: string; build_commit?: string; build_dirty?: string }) : [];
  }
  return { dir, repo, data, env, log, mock, git, run, calls };
}

/** A bare repository with the fixture's main, whose `stable` is at `commit`. */
function publish(f: ReturnType<typeof fixture>, commit: string | null, name = 'remote.git') {
  const remote = join(f.dir, name);
  const clone = spawnSync('git', ['clone', '--bare', f.repo, remote], { env: f.env, encoding: 'utf8' });
  expect(clone.status, clone.stderr).toBe(0);
  if (commit) {
    const stable = spawnSync('git', ['-C', remote, 'branch', 'stable', commit], { env: f.env, encoding: 'utf8' });
    expect(stable.status, stable.stderr).toBe(0);
  }
  return remote;
}

function upstream(f: ReturnType<typeof fixture>, deployExit = 0) {
  // Commit a lightweight deploy fixture. The real helper's contracts are tested
  // separately; this suite checks CLI dispatch and re-exec after Git updates.
  writeFileSync(join(f.repo, 'scripts/deploy.sh'), `#!/usr/bin/env bash
set -eu
printf '%s\\n' "$*" > "$MOCK_DEPLOY_LOG"
printf '%s\\n' "$ENV_FILE" >> "$MOCK_DEPLOY_LOG"
exit ${deployExit}
`);
  f.git('add', 'scripts/deploy.sh');
  f.git('commit', '-m', 'deploy fixture');
  const previous = f.git('rev-parse', 'HEAD');
  writeFileSync(join(f.repo, 'upstream-marker'), 'next revision');
  // Updated code must run in the very same update, with the inherited lock.
  const cli = join(f.repo, 'bin/orchestrator');
  writeFileSync(cli, readFileSync(cli, 'utf8').replace('Update complete:', 'Updated CLI ran:'));
  f.git('add', 'upstream-marker', 'bin/orchestrator');
  f.git('commit', '-m', 'next');
  const target = f.git('rev-parse', 'HEAD');
  // main is always one commit further than stable: that commit has no green CI
  // run, so no update may ever pick it up.
  f.git('commit', '--allow-empty', '-m', 'not tested yet');
  const remote = publish(f, target);
  // Only a disposable fixture is reset; never the shared workspace.
  f.git('reset', '--hard', previous);
  return { previous, target, remote, deployLog: join(f.dir, 'deploy.log') };
}

afterEach(() => { for (const dir of fixtures.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe('deploy.sh deploys the committed checkout at once', () => {
  const ARGS = ['--skip-wrappers', '--no-cleanup', '--no-wait', '--service', 'api', '--skip-git'];
  function deployable() {
    const f = fixture();
    const chown = join(f.dir, 'mock/chown');
    writeFileSync(chown, '#!/bin/sh\nexit 0\n');
    chmodSync(chown, 0o755);
    const tested = f.git('rev-parse', 'HEAD');
    f.git('commit', '--allow-empty', '-m', 'not tested yet');
    f.git('remote', 'add', 'github', publish(f, tested));
    const deploy = (...extra: string[]) => spawnSync('bash', [join(f.repo, 'scripts/deploy.sh'), ...ARGS, ...extra],
      { cwd: f.dir, env: f.env, encoding: 'utf8', timeout: 15000 });
    const touched = () => f.calls().some((c) => ['build', 'up', 'run', 'stop'].some((verb) => c.args.includes(verb)));
    return { f, tested, deploy, touched };
  }

  it('deploys a commit CI has not passed yet, without reading stable', () => {
    // Operator decision 2026-12-18: a feature is live minutes after the push;
    // CI checks the same commit on GitHub afterwards.
    const { f, deploy } = deployable();
    f.git('remote', 'set-url', 'github', join(f.dir, 'missing.git'));
    const r = deploy();
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('at once; CI checks it on GitHub after the push');
    expect(r.stdout).not.toContain('CI passed');
  });

  it('with --require-tested-commit, refuses an untested commit before it changes anything, also with --skip-git', () => {
    const { f, deploy, touched } = deployable();
    const env = readFileSync(join(f.repo, '.env'), 'utf8');
    const r = deploy('--require-tested-commit');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('is not in stable');
    expect(r.stderr).toContain('--allow-untested-commit');
    expect(touched()).toBe(false);
    expect(readFileSync(join(f.repo, '.env'), 'utf8')).toBe(env);
  });

  it('with --require-tested-commit, deploys a commit stable has moved past', () => {
    const { f, tested, deploy } = deployable();
    f.git('reset', '--hard', `${tested}`);
    const github = f.git('remote', 'get-url', 'github');
    expect(spawnSync('git', ['-C', github, 'branch', '-f', 'stable', 'main'], { env: f.env }).status).toBe(0);
    const r = deploy('--require-tested-commit');
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('CI passed for');
  });

  it('refuses tracked changes on top of a tested commit', () => {
    const { f, tested, deploy, touched } = deployable();
    f.git('reset', '--hard', tested);
    writeFileSync(join(f.repo, 'bin/setup.sh'), '# changed\n');
    const r = deploy();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('uncommitted changes');
    expect(touched()).toBe(false);
  });

  it('refuses an untracked file on top of a tested commit, which the image build would copy', () => {
    const { f, tested, deploy, touched } = deployable();
    f.git('reset', '--hard', tested);
    mkdirSync(join(f.repo, 'api/src/db/migrations'), { recursive: true });
    writeFileSync(join(f.repo, 'api/src/db/migrations/9999_stray.sql'), 'DROP TABLE hosts;\n');
    const r = deploy();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('uncommitted changes or untracked files');
    expect(r.stderr).toContain('api/src/db/migrations/9999_stray.sql');
    expect(r.stdout).not.toContain('CI passed');
    expect(touched()).toBe(false);
  });

  it('with --require-tested-commit, refuses when stable cannot be read', () => {
    const { f, deploy, touched } = deployable();
    f.git('remote', 'set-url', 'github', join(f.dir, 'missing.git'));
    const r = deploy('--require-tested-commit');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('could not fetch branch stable');
    expect(touched()).toBe(false);
  });

  it('takes the named emergency flag and says what it skipped', () => {
    const { f, deploy } = deployable();
    f.git('remote', 'set-url', 'github', join(f.dir, 'missing.git'));
    const r = deploy('--require-tested-commit', '--allow-untested-commit');
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('WARNING: --allow-untested-commit');
  });
});

describe('install.sh browser installs the optional browser', () => {
  const HEALTHY = { CONTAINER_STATES: JSON.stringify({ browser: 'running healthy' }) };
  function browser(args: string[], overrides: NodeJS.ProcessEnv = {}, envFile?: string) {
    const f = fixture();
    if (envFile !== undefined) writeFileSync(join(f.repo, '.env'), `DATA_ROOT=${f.data}\nAUTH_ENCRYPTION_KEY=fixture-secret\n${envFile}`);
    // The fixture has no root; what matters is whom the installer hands the files to.
    writeFileSync(join(f.mock, 'chown'), `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> ${join(f.dir, 'chown.log')}\n`);
    chmodSync(join(f.mock, 'chown'), 0o755);
    const r = spawnSync('bash', [join(f.repo, 'bin/install.sh'), 'browser', ...args], { cwd: f.dir, encoding: 'utf8', timeout: 20000, env: { ...f.env, ...overrides } });
    const store = join(f.data, 'store/browser');
    return {
      ...r, store, f,
      profiles: /^COMPOSE_PROFILES=(.*)$/m.exec(readFileSync(join(f.repo, '.env'), 'utf8'))?.[1]?.replaceAll(/["']/g, ''),
      did: (word: string) => f.calls().some((c) => c.args.includes(word)),
    };
  }
  const mode = (path: string) => (statSync(path).mode & 0o777).toString(8);

  it('needs on, off or status, and status changes nothing', () => {
    expect(browser([]).stderr).toContain('browser needs one of: on, off, status');
    const r = browser(['status', '--json'], HEALTHY);
    expect(JSON.parse(r.stdout)).toEqual({ step: 'browser', ok: true, detail: 'Browser: healthy', browser: 'healthy' });
    expect(browser(['status']).stdout).toBe('Browser: absent\n');
    expect([r.did('up'), r.did('pull'), existsSync(r.store)]).toEqual([false, false, false]);
  });

  it('starts it with a private token and keeps the other profiles', () => {
    const r = browser(['on', '--json'], HEALTHY, 'COMPOSE_PROFILES=caddy,advisor\n');
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout.trim())).toMatchObject({ ok: true, browser: 'healthy' });
    expect(r.profiles).toBe('caddy,advisor,browser');
    const token = readFileSync(join(r.store, 'host-token'), 'utf8');
    expect(token).toMatch(/^[0-9a-f]{64}\n$/);
    expect(r.stdout + r.stderr).not.toContain(token.trim());
    expect([mode(r.store), mode(join(r.store, 'files')), mode(join(r.store, 'host-token'))]).toEqual(['750', '710', '640']);
    expect(readFileSync(join(r.f.dir, 'chown.log'), 'utf8')).toContain('10001:10001');
    const up = r.f.calls().find((c) => c.args.includes('up'))!;
    expect(up.args.slice(-4)).toEqual(['up', '-d', '--no-deps', 'browser'].slice(-4));
    // A second run finds everything in place and does not replace a token in use.
    const again = spawnSync('bash', [join(r.f.repo, 'bin/install.sh'), 'browser', 'on'], { cwd: r.f.dir, encoding: 'utf8', env: { ...r.f.env, ...HEALTHY } });
    expect(again.status, again.stderr).toBe(0);
    expect(readFileSync(join(r.store, 'host-token'), 'utf8')).toBe(token);
  });

  it('leaves nothing behind where Chromium cannot build its sandbox', () => {
    const r = browser(['on'], { ...HEALTHY, NO_SANDBOX: '1' });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("Chromium's sandbox does not work here");
    expect([r.did('up'), existsSync(r.store), r.profiles]).toEqual([false, false, '']);
  });

  it('does not lose the bundled proxy of an installation that never recorded its profiles', () => {
    const r = browser(['on'], { CONTAINER_STATES: JSON.stringify({ browser: 'running healthy', caddy: 'running' }) }, '');
    expect(r.status, r.stderr).toBe(0);
    expect(r.profiles).toBe('caddy,browser');
  });

  it('stops it and keeps the profile with its logins', () => {
    const r = browser(['off'], HEALTHY, 'COMPOSE_PROFILES=caddy,browser\n');
    expect(r.status, r.stderr).toBe(0);
    expect(r.profiles).toBe('caddy');
    const rm = r.f.calls().find((c) => c.args.includes('rm'))!;
    expect(rm.args.slice(-4)).toEqual(['rm', '--stop', '--force', 'browser']);
    expect(r.did('--volumes')).toBe(false);
  });
});

describe('install.sh api-traffic recovers the kill switch on the server', () => {
  function traffic(args: string[], overrides: NodeJS.ProcessEnv = {}) {
    const f = fixture();
    // The API answers /readyz at once; a real curl would wait two minutes for nothing.
    writeFileSync(join(f.mock, 'curl'), '#!/usr/bin/env bash\nprintf \'{}\\n200\'\n');
    chmodSync(join(f.mock, 'curl'), 0o755);
    const r = spawnSync('bash', [join(f.repo, 'bin/install.sh'), 'api-traffic', ...args], { cwd: f.dir, encoding: 'utf8', timeout: 20000,
      env: { ...f.env, ...overrides } });
    const runs = f.calls().filter((c) => c.args.includes('api-traffic.js')).map((c) => c.args.at(-1));
    // The owner cutover reads the compose config first; nothing else does here.
    const cutover = f.calls().some((c) => c.args.includes('config') && !c.args.includes('--services'));
    const noDeps = f.calls().filter((c) => c.args.includes('api-traffic.js')).every((c) => c.args.includes('--no-deps'));
    return { ...r, runs, cutover, noDeps, stopped: f.calls().some((c) => c.args.includes('stop')) };
  }

  it('needs on, off or status', () => {
    for (const args of [[], ['enable'], ['--json']]) {
      const r = traffic(args);
      expect(r.status).toBe(2);
      expect(r.stderr).toContain('api-traffic needs one of: on, off, status');
      expect(r.runs).toEqual([]);
    }
  });

  it('reads the state without stopping anything', () => {
    const human = traffic(['status'], { TRAFFIC: 'off' });
    expect(human.status, human.stderr).toBe(0);
    expect(human.stdout).toBe('API traffic: Off\n');
    const json = traffic(['status', '--json'], { TRAFFIC: 'on' });
    expect(JSON.parse(json.stdout)).toEqual({ step: 'api-traffic', ok: true, detail: 'API traffic: On', api_traffic: 'on', changed: false });
    for (const r of [human, json]) expect([r.runs, r.cutover, r.stopped]).toEqual([['status'], false, false]);
  });

  it('changes nothing in a dry run or when traffic already is as asked', () => {
    const dry = traffic(['on', '--dry-run'], { TRAFFIC: 'off' });
    expect(dry.status, dry.stderr).toBe(0);
    expect(dry.stderr).toContain('dry run: would read the current state');
    expect([dry.runs, dry.cutover]).toEqual([[], false]);
    const same = traffic(['on', '--json'], { TRAFFIC: 'on' });
    expect(same.status, same.stderr).toBe(0);
    expect(JSON.parse(same.stdout)).toMatchObject({ api_traffic: 'on', changed: false });
    expect([same.runs, same.cutover]).toEqual([['status'], false]);
  });

  it('turns traffic back on through the owner cutover, without starting dependencies', () => {
    const r = traffic(['on', '--json'], { TRAFFIC: 'off' });
    expect(r.status, r.stderr).toBe(0);
    expect(r.runs).toEqual(['status', 'on']);
    expect(r.cutover).toBe(true);
    expect(r.noDeps).toBe(true);
    expect(JSON.parse(r.stdout.trim().split('\n').at(-1)!)).toEqual({ step: 'api-traffic', ok: true, detail: 'API traffic: On', api_traffic: 'on', changed: true });
  });

  it('reports a refused write instead of claiming success', () => {
    const r = traffic(['off', '--json'], { TRAFFIC: 'on', TRAFFIC_WRITE_FAILS: '1' });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('could not turn API traffic Off: Another control-plane owner');
    expect(JSON.parse(r.stdout.trim().split('\n').at(-1)!)).toMatchObject({ step: 'api-traffic', ok: false });
  });
});

describe('install.sh reset-owner-password needs only MySQL', () => {
  function reset(overrides: NodeJS.ProcessEnv = {}) {
    const f = fixture();
    writeFileSync(join(f.mock, 'curl'), '#!/usr/bin/env bash\nprintf \'{}\\n200\'\n');
    chmodSync(join(f.mock, 'curl'), 0o755);
    const password = join(f.dir, 'password');
    writeFileSync(password, 'a new owner password\n');
    const r = spawnSync('bash', [join(f.repo, 'bin/install.sh'), 'reset-owner-password', '--admin-pass-file', password],
      { cwd: f.dir, encoding: 'utf8', timeout: 20000, env: { ...f.env, ...overrides } });
    const calls = f.calls().map((c) => c.args);
    const at = (match: (a: string[]) => boolean) => calls.findIndex(match);
    return { ...r, calls, at };
  }

  it('starts MySQL first and runs the tool without the other dependencies', () => {
    const r = reset();
    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr).toContain("owner 'ada' can sign in with the new password");
    const mysql = r.at((a) => a.includes('up') && a.at(-1) === 'mysql');
    const tool = r.at((a) => a.includes('reset-owner-password.js'));
    expect(mysql).toBeGreaterThan(-1);
    expect(r.calls[mysql]).toEqual(expect.arrayContaining(['--no-build', '--wait']));
    expect(tool).toBeGreaterThan(mysql);
    // An unhealthy auth-runner (depends_on: service_healthy) must not block the reset.
    expect(r.calls[tool]).toContain('--no-deps');
  });

  it('stops nothing when MySQL cannot start', () => {
    const r = reset({ UP_FAILS_FOR: 'mysql' });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('MySQL did not start');
    expect(r.calls.some((a) => a.includes('stop'))).toBe(false);
    expect(r.calls.some((a) => a.includes('reset-owner-password.js'))).toBe(false);
  });
});

describe('local instance CLI', () => {
  it('keeps writable fixtures private when their source paths are symlinks', () => {
    const mirror = mkdtempSync(join(tmpdir(), 'instance-cli-linked-source-'));
    fixtures.push(mirror);
    for (const path of ['bin', 'scripts', 'docker-compose.yml', 'wrappers']) {
      symlinkSync(join(sourceRoot, path), join(mirror, path));
    }
    const f = fixture(mirror);
    const paths = ['bin/install.sh', 'bin/orchestrator', 'bin/setup.sh', 'bin/lib/instance-compose.sh',
      'scripts/deploy.sh', 'docker-compose.yml', 'wrappers/Makefile'];
    for (const path of paths) {
      expect(realpathSync(join(f.repo, path))).toBe(join(realpathSync(f.repo), path));
    }
    for (const path of paths) {
      const original = readFileSync(join(mirror, path));
      writeFileSync(join(f.repo, path), 'fixture-only');
      expect(readFileSync(join(mirror, path))).toEqual(original);
    }
  });

  it('shows help without Docker and rejects unknown commands/options', () => {
    const f = fixture();
    expect(f.run(['--help'], { DAEMON_EXIT: '1' }).status).toBe(0);
    expect(f.run(['start', '--help']).status).toBe(0);
    expect(f.calls()).toEqual([]);
    expect(f.run(['unknown']).status).toBe(2);
    expect(f.run(['start', '--json']).status).toBe(2);
    expect(f.run(['update', '--repo-url']).status).toBe(2);
  });

  const envValue = (f: ReturnType<typeof fixture>, key: string) => spawnSync('bash',
    ['-c', '. "$1/bin/lib/instance-compose.sh"; ENV_PATH="$1/.env"; instance_env_get "$2"', '-', f.repo, key],
    { encoding: 'utf8' }).stdout;

  it('stops a one-CPU host in the prerequisites, before any build', () => {
    const f = fixture();
    const prereqs = (count: string) => {
      writeFileSync(join(f.mock, 'nproc'), `#!/bin/sh\necho ${count}\n`);
      chmodSync(join(f.mock, 'nproc'), 0o755);
      return f.run(['setup', '--only', 'prereqs', '--non-interactive']);
    };
    const one = prereqs('1');
    expect(one.status).toBe(1);
    expect(one.stderr).toContain('this host has 1 CPU and the stack needs at least 2');
    const two = prereqs('2');
    expect(two.status, two.stderr).toBe(0);
    expect(two.stderr).not.toContain('needs at least 2');
  });

  it('starts every service that belongs to no profile', () => {
    const f = fixture();
    for (const step of ['datatier', 'apptier']) {
      const r = f.run(['setup', '--only', step, '--non-interactive', '--no-build']);
      expect(r.status, r.stderr).toBe(0);
    }
    const started = new Set(f.calls().filter(c => c.args.includes('up')).flatMap(c => c.args));
    const compose = yaml.load(readFileSync(join(sourceRoot, 'docker-compose.yml'), 'utf8')) as
      { services: Record<string, { profiles?: string[] }> };
    const expected = Object.keys(compose.services).filter(name => !compose.services[name]!.profiles);
    expect(expected).toContain('auth-login');
    expect(expected.filter(name => !started.has(name))).toEqual([]);
  });

  it('installs from an empty directory to a claimed console, and a second run changes nothing', () => {
    const f = fixture();
    rmSync(join(f.repo, '.env'));
    cpSync(join(sourceRoot, '.env.example'), join(f.repo, '.env.example'));
    const fake = (name: string, body: string) => {
      writeFileSync(join(f.mock, name), body);
      chmodSync(join(f.mock, name), 0o755);
    };
    // Root's chown, the Go build and the running API are the only stand-ins.
    fake('chown', '#!/bin/sh\nexit 0\n');
    fake('go', '#!/bin/sh\nexit 0\n');
    fake('make', `#!/usr/bin/env python3
import os, sys
v = dict(x.split('=', 1) for x in sys.argv if '=' in x)
if 'PUBLIC_KEY_FILE' in v:
    open(v['OUTROOT'] + '/key', 'w').write(open(v['PUBLIC_KEY_FILE']).read())
else:
    key = open(v['OUTROOT'] + '/key').read()
    for p in ['linux-amd64', 'linux-arm64', 'darwin-amd64', 'darwin-arm64', 'freebsd-amd64']:
        d = f"{v['PUBLISH_ROOT']}/cxx/{p}"; b = f"{d}/v{v['VERSION']}"; os.makedirs(b)
        open(f'{d}/manifest.json', 'w').write(f'{{"current": "{v["VERSION"]}"}}')
        open(f'{b}/cxx', 'w').write(key); os.chmod(f'{b}/cxx', 0o755)
`);
    mkdirSync(join(f.repo, 'wrappers/scripts'), { recursive: true });
    writeFileSync(join(f.repo, 'wrappers/scripts/publish-pfsense-ports.py'), '');
    const owner = join(f.dir, 'owner.json');
    fake('curl', `#!/usr/bin/env python3
import os, sys
url = next(x for x in sys.argv if x.startswith('http')); owner = ${JSON.stringify(owner)}
if '--data-binary' in sys.argv:
    open(owner, 'w').write(sys.stdin.read()); print('{}\\n201', end='')
elif url.endswith('/admin/setup/status'):
    print('\\n401' if os.path.exists(owner) else '{"owner_created":false}\\n200', end='')
else: print('{"ok":true,"checks":[]}\\n200', end='')
`);
    const password = join(f.dir, 'owner-password');
    writeFileSync(password, 'correct horse "battery" \\ staple\n');
    const install = () => f.run(['setup', '--non-interactive', '--url', 'https://console.example.org', '--tls', 'none',
      '--data-root', f.data, '--admin-name', 'Ada', '--admin-user', 'ada', '--admin-email', 'ada@example.org',
      '--admin-pass-file', password], { REAL_NODE: '1' }, 60000);

    const first = install();
    expect(first.status, first.stderr).toBe(0);
    expect(first.stderr).toContain('READY');
    expect(JSON.parse(readFileSync(owner, 'utf8'))).toMatchObject({ username: 'ada', password: 'correct horse "battery" \\ staple' });
    expect(envValue(f, 'PUBLIC_BASE_URL')).toBe('https://console.example.org');
    expect(envValue(f, 'AUTH_LOGIN_SHARED_SECRET')).toHaveLength(48);
    expect(existsSync(join(f.data, 'store/wrapper/v2/keys/installation-signing.ed25519'))).toBe(false);
    // The order the API depends on: schema, then signing key, then the API.
    const order = f.calls().map(c => c.args.join(' ')).filter(a => / (up|run) (?!--help)/.test(a));
    const at = (part: string) => order.findIndex(a => a.includes(part));
    expect(at('mysql auth-runner')).toBeGreaterThan(-1);
    expect(at('migrate.js --init-schema')).toBeGreaterThan(at('mysql auth-runner'));
    expect(at('setup-signing-key.js')).toBeGreaterThan(at('migrate.js --init-schema'));
    expect(at('api media-worker slop-worker')).toBeGreaterThan(at('setup-signing-key.js'));
    expect(at('auth-login')).toBeGreaterThan(at('api media-worker slop-worker'));

    const env = readFileSync(join(f.repo, '.env'), 'utf8');
    const second = install();
    expect(second.status, second.stderr).toBe(0);
    expect(readFileSync(join(f.repo, '.env'), 'utf8')).toBe(env);
  }, 130000);

  it('finishes the install when only console sign-in or the chat cannot start', () => {
    const f = fixture();
    const setup = ['setup', '--only', 'apptier', '--non-interactive'];
    const r = f.run(setup, { UP_FAILS_FOR: 'auth-login' });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr).toContain('docker compose logs auth-login');
    const chat = f.run(setup, { UP_FAILS_FOR: 'chat-runner' });
    expect(chat.status, chat.stderr).toBe(0);
    expect(chat.stderr).toContain('docker compose logs chat-runner');
    expect(f.run(setup, { UP_FAILS_FOR: 'media-worker' }).status).not.toBe(0);
  });

  it('stops the data root step when the container user cannot own its directories', () => {
    const f = fixture();
    writeFileSync(join(f.mock, 'chown'), '#!/bin/sh\nexit 1\n');
    chmodSync(join(f.mock, 'chown'), 0o755);
    const root = join(f.dir, 'data root');
    const r = f.run(['setup', '--only', 'dataroot', '--non-interactive', '--data-root', root]);
    expect(r.status).toBe(1);
    const quoted = root.replace(' ', '\\ ');
    expect(r.stderr).toContain(`sudo chown -R 10001:10001 ${['slop', 'transfers', 'agent-chat', 'chat', 'advisor', 'board-exports', '.control-plane-owner.lock']
      .map(name => `${quoted}/store/${name}`).join(' ')}\n`);
    expect(envValue(f, 'DATA_ROOT')).toBe(root);
    expect(existsSync(join(root, 'backups'))).toBe(false);

    // After the printed command, a run without root passes: chown still fails,
    // but the owner is right.
    writeFileSync(join(f.mock, 'stat'), '#!/bin/sh\necho 10001:10001\n');
    chmodSync(join(f.mock, 'stat'), 0o755);
    const again = f.run(['setup', '--only', 'dataroot', '--non-interactive', '--data-root', root]);
    expect(again.status, again.stderr).toBe(0);
  });

  it.each([
    'plain-Passw0rd', 'back\\slash\\n', 'do$llar${X}', 'sha #rp#', 'dou"ble', "it's", "'leading", 'end\\', ' edge ',
    'a\\b$c #d "e"',
  ])('stores the database password %j unchanged', (password) => {
    const f = fixture();
    const file = join(f.dir, 'password');
    writeFileSync(file, `${password}\n`);
    const r = f.run(['setup', '--only', 'secrets', '--non-interactive', '--db-pass-file', file]);
    if (password === "'leading") {
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('DB_PASSWORD cannot be stored');
      expect(r.stderr).not.toContain(password);
      return;
    }
    expect(r.status, r.stderr).toBe(0);
    expect(envValue(f, 'DB_PASSWORD')).toBe(password);
    // Compose reads the file too; it needs the literal form for `$` and ` #`.
    if (/[$#"\s]/.test(password)) {
      expect(readFileSync(join(f.repo, '.env'), 'utf8')).toContain(`\nDB_PASSWORD='${password}'\n`);
    }
  });

  it('lets doctor name a broken container and the published database passwords', () => {
    const f = fixture();
    writeFileSync(join(f.repo, 'docker-compose.yml'), '');
    const states = { mysql: 'running healthy', 'auth-runner': 'running unhealthy', 'media-worker': 'exited' };
    const r = spawnSync('bash', [join(f.repo, 'bin/install.sh'), 'doctor'], { cwd: f.dir, encoding: 'utf8', timeout: 20000,
      env: { ...f.env, CONTAINER_STATES: JSON.stringify(states) } });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('container mysql');
    expect(r.stderr).toContain('container auth-runner is running unhealthy');
    expect(r.stderr).toContain('container media-worker is exited');
    expect(r.stderr).toContain('DB_PASSWORD is the published default');
    expect(r.stderr).not.toContain('fixture-secret');
  });

  it('refuses installer wrapper regeneration with an existing API', () => {
    const f = fixture();
    const result = f.run(['setup', '--only', 'wrappers', '--non-interactive'], { EXISTING_API: '1' });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('use scripts/deploy.sh');
    expect(f.calls().some(call => call.args.includes('build') || call.args.includes('stop'))).toBe(false);
  });

  it('starts repeatedly and stops all profiles without deleting data', () => {
    const f = fixture();
    expect(f.run(['start']).status).toBe(0);
    expect(f.run(['start']).status).toBe(0);
    expect(f.run(['stop']).status).toBe(0);
    const calls = f.calls();
    expect(calls.filter(c => c.args.includes('up'))).toHaveLength(2);
    const stop = calls.find(c => c.args.includes('stop'))!;
    expect(stop.args).toContain('*');
    expect(calls.some(c => c.args.includes('down') || c.args.includes('rm'))).toBe(false);
    expect(calls.find(c => c.args.includes('up'))!.args).toEqual(expect.arrayContaining([
      '--project-directory', f.repo, '-f', join(f.repo, 'docker-compose.yml'), '-p', 'codex-orchestrator',
      '--no-build', '--wait', '--wait-timeout', '420',
    ]));
  });

  it('loads custom env literally, overrides interpolation and detects old Caddy', () => {
    const f = fixture();
    const path = join(f.repo, '.env.local');
    writeFileSync(path, `DATA_ROOT='${f.data}/custom'\nENV_FILE=./.env\nCOMPOSE_PROFILES=caddy\nPROBE=$(touch ${f.dir}/executed)\n`);
    const r = f.run(['status', '--env-file', '.env.local', '--json'], { DATA_ROOT: '/wrong', PS_ARRAY: '1' });
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout).state).toBe('ready');
    const c = f.calls().find(c => c.args.includes('config'))!;
    expect(c.env_file).toBe(path);
    expect(c.data_root).toBe(`${f.data}/custom`);
    expect(c.probe).toContain('$(touch');
    expect(existsSync(join(f.dir, 'executed'))).toBe(false);
    expect(c.args).toContain('caddy');
    writeFileSync(join(f.repo, '.env'), readFileSync(join(f.repo, '.env'), 'utf8').replace('COMPOSE_PROFILES=\n', ''));
    expect(f.run(['start'], { EXISTING_CADDY: '1' }).status).toBe(0);
    expect(f.calls().filter(c => c.args.includes('up')).at(-1)!.args).toContain('caddy');
  });

  it.each([
    [{ SERVICE_STATE: 'exited' }, 'stopped'],
    [{ MISSING_SERVICE: '1' }, 'partial'],
    [{ SERVICE_HEALTH: 'unhealthy' }, 'unhealthy'],
    [{ NOT_READY: '1' }, 'unhealthy'],
    [{ READY_EXIT: '1' }, 'unhealthy'],
  ])('reports a non-ready status with exit 1: %s', (env, state) => {
    const f = fixture();
    const r = f.run(['status', '--json'], env);
    expect(r.status, r.stderr).toBe(1);
    expect(JSON.parse(r.stdout).state).toBe(state);
    expect(f.calls().some(c => c.args.includes('up') || c.args.includes('stop'))).toBe(false);
    expect(existsSync(join(f.repo, '.orchestrator.lock'))).toBe(false);
    expect(r.stdout).not.toContain('fixture-secret');
  });

  it('fails clearly on missing configuration, unavailable Docker and unhealthy start', () => {
    const f = fixture();
    expect(f.run(['start'], { DAEMON_EXIT: '1' }).stderr).toContain('Docker daemon is unreachable');
    const unhealthyStart = f.run(['start'], { UP_EXIT: '7' });
    expect(unhealthyStart.status).toBe(1);
    expect(unhealthyStart.stderr).toContain('exit 7');
    expect(f.run(['start'], { NOT_READY: '1' }).status).toBe(1);
    rmSync(join(f.repo, '.env'));
    const r = f.run(['start']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('run bin/orchestrator setup');
  });

  it('forwards setup flags and shares the mutation lock while status stays available', async () => {
    const f = fixture();
    const r = f.run(['setup', '--help']);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('--non-interactive');
    expect(f.calls()).toEqual([]);
    writeFileSync(join(f.repo, 'bin/install.sh'), '#!/usr/bin/env bash\nprintf "%s\\n" "$@"\n');
    const setup = f.run(['setup', '--non-interactive', '--tls', 'none']);
    expect(setup.status).toBe(0);
    expect(setup.stdout).toBe('--non-interactive\n--tls\nnone\n');
    const holder = spawn('flock', [join(f.repo, '.orchestrator.lock'), 'sh', '-c', 'echo locked; cat'], { stdio: 'pipe' });
    try {
      await new Promise<void>((res) => holder.stdout.once('data', () => res()));
      expect(f.run(['stop']).stderr).toContain('another instance command holds');
      expect(f.run(['setup']).status).toBe(1);
      expect(f.run(['status', '--json']).status).toBe(0);
    } finally {
      holder.stdin.end();
      await new Promise<void>((res) => holder.once('exit', () => res()));
    }
  });

  it('persists the TLS profile and preserves unrelated profiles when it is disabled', () => {
    const f = fixture();
    writeFileSync(join(f.repo, '.env'), readFileSync(join(f.repo, '.env'), 'utf8')
      .replace('COMPOSE_PROFILES=', 'COMPOSE_PROFILES=metrics'));
    const acme = f.run(['setup', '--only', 'tls', '--non-interactive', '--tls', 'acme', '--acme-email', 'fixture@example.invalid']);
    expect(acme.status, acme.stderr).toBe(0);
    expect(readFileSync(join(f.repo, '.env'), 'utf8')).toContain('COMPOSE_PROFILES=metrics,caddy');
    const none = f.run(['setup', '--only', 'tls', '--non-interactive', '--tls', 'none'], { EXISTING_CADDY: '1' });
    expect(none.status, none.stderr).toBe(0);
    expect(readFileSync(join(f.repo, '.env'), 'utf8')).toContain('COMPOSE_PROFILES=metrics\n');
    expect(f.run(['start'], { EXISTING_CADDY: '1' }).status).toBe(0);
    expect(f.calls().filter(c => c.args.includes('up')).at(-1)!.args).not.toContain('caddy');
  });

  it('resumes setup with persisted Caddy and uses the selected env file for deployment', () => {
    const f = fixture();
    writeFileSync(join(f.repo, '.env.local'), `DATA_ROOT=${f.data}\nCOMPOSE_PROFILES=caddy\n`);
    const r = f.run(['setup', '--only', 'apptier', '--non-interactive'], { ENV_FILE: '.env.local' });
    expect(r.status, r.stderr).toBe(0);
    const start = f.calls().find(c => c.args.includes('up') && c.args.includes('api'))!;
    expect(start.args).toContain('caddy');
    expect(start.args).toContain('media-worker');
    expect(start.env_file).toBe(join(f.repo, '.env.local'));
    f.git('remote', 'add', 'github', publish(f, f.git('rev-parse', 'HEAD')));
    // The real deploy helper fails intentionally at this mock's missing active
    // signer, but its Compose configuration must already be identical.
    const deploy = spawnSync('bash', [join(f.repo, 'scripts/deploy.sh'), '--skip-git', '--no-cleanup'],
      { cwd: f.dir, env: { ...f.env, ENV_FILE: '.env.local' }, encoding: 'utf8', timeout: 15000 });
    expect(deploy.status).not.toBe(0);
    const config = f.calls().filter(c => c.args.includes('config')).at(-1)!;
    expect(config.env_file).toBe(join(f.repo, '.env.local'));
    expect(config.data_root).toBe(f.data);
    expect(config.args).toContain('caddy');
  });

  it.each([false, true])('stamps the sources actually built after a pull (skip git: %s)', (skipGit) => {
    const f = fixture();
    // Ownership changes belong to deployment, not this unprivileged fixture.
    const chown = join(f.dir, 'mock/chown');
    writeFileSync(chown, '#!/bin/sh\nexit 0\n');
    chmodSync(chown, 0o755);
    const previous = f.git('rev-parse', 'HEAD');
    writeFileSync(join(f.repo, 'source-update'), 'new application sources');
    f.git('add', 'source-update');
    f.git('commit', '-m', 'source update');
    const target = f.git('rev-parse', 'HEAD');
    const remote = publish(f, target);
    f.git('remote', 'add', 'github', remote);
    if (!skipGit) {
      // Reset only this disposable fixture to exercise a real fast-forward.
      f.git('reset', '--hard', previous);
      f.git('remote', 'add', 'origin', remote);
      f.git('fetch', 'origin');
      f.git('branch', '--set-upstream-to=origin/main', 'main');
    }
    const args = ['--skip-wrappers', '--no-cleanup', '--no-wait', '--service', 'api'];
    if (skipGit) args.push('--skip-git');
    const result = spawnSync('bash', [join(f.repo, 'scripts/deploy.sh'), ...args],
      { cwd: f.dir, env: f.env, encoding: 'utf8', timeout: 15000 });
    expect(result.status, result.stderr).toBe(0);
    expect(f.git('rev-parse', 'HEAD')).toBe(target);
    const build = f.calls().find(c => c.args.includes('build') && c.args.includes('api'))!;
    expect(build).toBeDefined();
    expect(build.build_commit).toBe(target);
    expect(build.build_dirty).toBe('false');
  });

  it('prunes only its own replaced images on the update path, and a failed prune does not fail the deploy', () => {
    const f = fixture();
    const chown = join(f.dir, 'mock/chown');
    writeFileSync(chown, '#!/bin/sh\nexit 0\n');
    chmodSync(chown, 0o755);
    f.git('remote', 'add', 'github', publish(f, f.git('rev-parse', 'HEAD')));
    const deploy = (extra: string[], overrides: NodeJS.ProcessEnv = {}) => {
      rmSync(f.log, { force: true });
      const r = spawnSync('bash', [join(f.repo, 'scripts/deploy.sh'), '--skip-wrappers', '--no-wait', '--service', 'api', '--skip-git', ...extra],
        { cwd: f.dir, env: { ...f.env, ...overrides }, encoding: 'utf8', timeout: 15000 });
      const prunes = f.calls().filter(c => c.args.includes('prune')).map(c => c.args.join(' '));
      return { ...r, prunes };
    };
    const direct = deploy([]);
    expect(direct.status, direct.stderr).toBe(0);
    expect(direct.prunes).toEqual(['image prune -f --filter label=com.docker.compose.project=codex-orchestrator',
      'builder prune -f --filter until=24h']);
    // bin/orchestrator update: the host's build cache belongs to every project on it.
    const update = deploy(['--no-builder-prune']);
    expect(update.status, update.stderr).toBe(0);
    expect(update.prunes).toEqual(['image prune -f --filter label=com.docker.compose.project=codex-orchestrator']);
    expect(deploy(['--no-cleanup']).prunes).toEqual([]);
    const failed = deploy([], { PRUNE_EXIT: '1' });
    expect(failed.status, failed.stderr).toBe(0);
    expect(failed.stdout).toContain('WARNING: pruning replaced images failed');
    expect(failed.stdout).toContain('deploy complete');
  });

  it('updates to stable and not to main, re-execs and retries without copying instance data', () => {
    const f = fixture();
    const u = upstream(f);
    // The github remote is independent of origin/upstream.
    f.git('remote', 'add', 'github', u.remote);
    const r = f.run(['update', '--profile', 'caddy'], { MOCK_DEPLOY_LOG: u.deployLog, SERVICE_STATE: 'running' });
    expect(r.status, r.stderr).toBe(0);
    expect(f.git('rev-parse', 'HEAD')).toBe(u.target);
    expect(r.stderr).toContain('Updated CLI ran:');
    expect(readFileSync(u.deployLog, 'utf8')).toContain('--skip-git --no-builder-prune --require-tested-commit --profile caddy');
    expect(existsSync(join(f.data, 'backups'))).toBe(false);
    expect(f.run(['update', '--repo-url', u.remote], { MOCK_DEPLOY_LOG: u.deployLog }).status).toBe(0);
    expect(f.calls().some(call => call.args.some(arg => arg.includes('mysqldump')))).toBe(false);
    expect(existsSync(join(f.data, 'backups'))).toBe(false);
  });

  it('refuses an update source without a stable branch instead of falling back to main', () => {
    const f = fixture();
    const u = upstream(f);
    f.git('fetch', u.remote, 'main');
    const remote = join(f.dir, 'main-only.git');
    expect(spawnSync('git', ['clone', '--bare', '--single-branch', '--branch', 'main', u.remote, remote], { env: f.env }).status).toBe(0);
    const r = f.run(['update', '--repo-url', remote], { MOCK_DEPLOY_LOG: u.deployLog });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('could not fetch branch stable');
    expect(f.git('rev-parse', 'HEAD')).toBe(u.previous);
    expect(existsSync(u.deployLog)).toBe(false);
  });

  it('says so when the checkout is ahead of stable', () => {
    const f = fixture();
    const u = upstream(f);
    f.git('fetch', u.remote, 'main');
    f.git('merge', '--ff-only', 'FETCH_HEAD');
    const r = f.run(['update', '--repo-url', u.remote], { MOCK_DEPLOY_LOG: u.deployLog });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('already ahead of stable');
    expect(existsSync(u.deployLog)).toBe(false);
  });

  it('checks the deploy against the repository the update came from', () => {
    const f = fixture();
    const u = upstream(f);
    const r = f.run(['update', '--repo-url', u.remote], { MOCK_DEPLOY_LOG: u.deployLog });
    expect(r.status, r.stderr).toBe(0);
    expect(readFileSync(u.deployLog, 'utf8')).toContain(`--stable-url ${u.remote}`);
    // Other installations take only commits CI has passed.
    expect(readFileSync(u.deployLog, 'utf8')).toContain('--require-tested-commit');
  });

  it('stops an update handed over by an older CLI, which still followed main, until CI has passed', () => {
    const f = fixture();
    const previous = f.git('rev-parse', 'HEAD');
    f.git('commit', '--allow-empty', '-m', 'main, not tested yet');
    const target = f.git('rev-parse', 'HEAD');
    const remote = publish(f, previous);
    f.git('remote', 'add', 'github', remote);
    // The old CLI already moved the checkout to main and runs the new one.
    const handover = spawnSync('bash', ['-c', 'exec 9>.orchestrator.lock; exec bin/orchestrator update'], {
      cwd: f.repo, encoding: 'utf8', timeout: 15000, env: { ...f.env, ORCHESTRATOR_UPDATE_PHASE: 'deploy',
        ORCHESTRATOR_PREVIOUS_REV: previous, ORCHESTRATOR_TARGET_REV: target },
    });
    expect(handover.status).toBe(1);
    expect(handover.stderr).toContain('CI has not passed for it. Wait');
    expect(f.calls().some((c) => c.args.some((arg) => ['build', 'up', 'stop'].includes(arg)))).toBe(false);
    expect(spawnSync('git', ['-C', remote, 'branch', '-f', 'stable', 'main'], { env: f.env }).status).toBe(0);
    // The mock has no signing key, so the deploy stops later, past this check.
    expect(f.run(['update']).stdout).toContain(`CI passed for ${target}`);
  });

  it('keeps the same update lock across a release checkout alias', () => {
    const f = fixture();
    const u = upstream(f);
    const alias = join(f.dir, 'current');
    symlinkSync(f.repo, alias, 'dir');
    const r = spawnSync(join(alias, 'bin/orchestrator'), ['update', '--repo-url', u.remote], {
      cwd: f.dir, env: { ...f.env, MOCK_DEPLOY_LOG: u.deployLog }, encoding: 'utf8', timeout: 15000,
    });
    expect(r.status, r.stderr).toBe(0);
    expect(f.git('rev-parse', 'HEAD')).toBe(u.target);
    expect(existsSync(u.deployLog)).toBe(true);
  });

  it.each(['dirty', 'untracked', 'ahead', 'diverged', 'branch'] as const)(
    'refuses %s checkouts before runtime changes', (kind) => {
      const f = fixture();
      const u = upstream(f);
      if (kind === 'dirty') writeFileSync(join(f.repo, 'bin/setup.sh'), 'dirty');
      if (kind === 'untracked') writeFileSync(join(f.repo, 'untracked'), 'local');
      if (kind === 'ahead') f.git('merge', '--ff-only', u.target);
      if (kind === 'ahead' || kind === 'diverged') {
        writeFileSync(join(f.repo, 'local-file'), 'local');
        f.git('add', 'local-file'); f.git('commit', '-m', 'local change');
      }
      if (kind === 'branch') f.git('switch', '-c', 'local');
      const head = f.git('rev-parse', 'HEAD');
      const r = f.run(['update', '--repo-url', u.remote], { MOCK_DEPLOY_LOG: u.deployLog });
      expect(r.status).toBe(1);
      expect(f.git('rev-parse', 'HEAD')).toBe(head);
      expect(f.calls().some(c => c.args.includes('up'))).toBe(false);
      expect(existsSync(u.deployLog)).toBe(false);
    });

  it('reports fetch and deploy failures, with the actual checkout revision', () => {
    const f = fixture();
    const u = upstream(f, 9);
    const fetch = f.run(['update', '--repo-url', join(f.dir, 'missing.git')]);
    expect(fetch.status).not.toBe(0);
    expect(fetch.stderr).toContain('stage: fetch');
    expect(f.calls().some(c => c.args.includes('up'))).toBe(false);
    const deploy = f.run(['update', '--repo-url', u.remote], { MOCK_DEPLOY_LOG: u.deployLog });
    expect(deploy.status).toBe(1);
    expect(deploy.stderr).toContain('exit 9');
    expect(deploy.stderr).toContain('stage: deploy');
    expect(deploy.stderr).toContain(u.target);
    expect(f.git('rev-parse', 'HEAD')).toBe(u.target);
    expect(existsSync(join(f.data, 'backups'))).toBe(false);
    expect(deploy.stderr).not.toContain('Update complete');
  });
});

// Opt-in real Docker control/update smoke. It uses a small readiness server and
// real MySQL, not provider credentials or the full fleet/wrapper installation.
// Only the fixture's Compose project name changes, to isolate the host's stack.
it.skipIf(process.env.TEST_INSTANCE_DOCKER !== '1')('controls isolated Docker containers and preserves MySQL data through update', () => {
  const f = fixture();
  const project = `instance-cli-${process.pid}-${Date.now()}`;
  const helper = join(f.repo, 'bin/lib/instance-compose.sh');
  writeFileSync(helper, readFileSync(helper, 'utf8').replace('-p codex-orchestrator', `-p ${project}`));
  const nodeImage = readFileSync(join(sourceRoot, 'Dockerfile'), 'utf8').match(/^ARG NODE_IMAGE=(.+)$/m)![1]!;
  const apiDir = join(f.repo, 'smoke-api');
  mkdirSync(apiDir);
  writeFileSync(join(apiDir, 'Dockerfile'), `FROM ${nodeImage}\nCOPY ready.js /ready.js\nCMD ["node", "/ready.js"]\n`);
  writeFileSync(join(apiDir, 'ready.js'), `const server = require('http').createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ok: true, checks: [{id: 'smoke', ok: true, critical: true}]}));
  }).listen(8080, '0.0.0.0');
  process.on('SIGTERM', () => server.close(() => process.exit(0)));\n`);
  writeFileSync(join(f.repo, 'docker-compose.yml'), `services:
  api:
    build: ./smoke-api
    healthcheck:
      test: ["CMD", "wget", "-q", "-O", "-", "http://127.0.0.1:8080/readyz"]
      interval: 1s
      timeout: 2s
      retries: 30
  mysql:
    image: mysql:8.4
    environment:
      MYSQL_ROOT_PASSWORD: smoke-root
      MYSQL_DATABASE: smoke
      MYSQL_USER: smoke
      MYSQL_PASSWORD: smoke-pass
    healthcheck:
      test: ["CMD", "mysqladmin", "ping", "-h", "127.0.0.1", "-uroot", "-psmoke-root"]
      interval: 1s
      timeout: 2s
      retries: 60
  caddy:
    image: ${nodeImage}
    profiles: [caddy]
    command: ["node", "-e", "setInterval(() => {}, 1000)"]
`);
  // Exercise real Docker builds and a schema change in the deploy adapter. The
  // production deploy's signer/provider checks have their own contract tests.
  writeFileSync(join(f.repo, 'scripts/deploy.sh'), `#!/usr/bin/env bash
set -euo pipefail
INSTANCE_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
source "$INSTANCE_ROOT/bin/lib/instance-compose.sh"
declare -a INSTANCE_PROFILES=()
instance_env_path
instance_compose build
instance_compose exec -T mysql sh -lc 'mysql -u"$MYSQL_USER" -p"$MYSQL_PASSWORD" "$MYSQL_DATABASE" -e "CREATE TABLE IF NOT EXISTS smoke_migration (id INT);"'
instance_compose up -d --wait --wait-timeout 90
`);
  f.git('add', 'bin/lib/instance-compose.sh', 'scripts/deploy.sh', 'docker-compose.yml', 'smoke-api');
  f.git('commit', '-m', 'Docker smoke fixture');
  const previous = f.git('rev-parse', 'HEAD');
  writeFileSync(join(f.repo, 'smoke-version'), 'next');
  f.git('add', 'smoke-version'); f.git('commit', '-m', 'Docker update target');
  const target = f.git('rev-parse', 'HEAD');
  const remote = join(f.dir, 'docker-remote.git');
  expect(spawnSync('git', ['clone', '--bare', f.repo, remote], { env: f.env }).status).toBe(0);
  expect(spawnSync('git', ['-C', remote, 'branch', 'stable', target], { env: f.env }).status).toBe(0);
  f.git('reset', '--hard', previous);
  const env = { ...f.env, PATH: process.env.PATH };
  const composeArgs = ['compose', '-p', project, '--project-directory', f.repo, '-f', join(f.repo, 'docker-compose.yml')];
  const docker = (args: string[]) => spawnSync('docker', [...composeArgs, ...args],
    { env, encoding: 'utf8', timeout: 150000 });
  const run = (args: string[]) => spawnSync(join(f.repo, 'bin/orchestrator'), args,
    { env, cwd: f.dir, encoding: 'utf8', timeout: 150000 });
  try {
    // Configure using the actual resumable installer, restricted to TLS so this
    // test never seeds fleet credentials or builds the four-platform wrappers.
    const setup = run(['setup', '--only', 'tls', '--non-interactive', '--tls', 'none']);
    expect(setup.status, setup.stderr).toBe(0);
    const built = docker(['build']);
    expect(built.status, built.stderr).toBe(0);
    const start = run(['start']);
    expect(start.status, start.stderr).toBe(0);
    expect(JSON.parse(run(['status', '--json']).stdout).state).toBe('ready');
    const seeded = docker(['exec', '-T', 'mysql', 'sh', '-lc',
      'mysql -u"$MYSQL_USER" -p"$MYSQL_PASSWORD" "$MYSQL_DATABASE" -e "CREATE TABLE smoke_data (value INT); INSERT INTO smoke_data VALUES (42);"']);
    expect(seeded.status, seeded.stderr).toBe(0);
    expect(run(['stop']).status).toBe(0);
    const stopped = run(['status', '--json']);
    expect(stopped.status).toBe(1);
    expect(JSON.parse(stopped.stdout).state).toBe('stopped');
    const update = run(['update', '--repo-url', remote]);
    expect(update.status, update.stderr).toBe(0);
    expect(f.git('rev-parse', 'HEAD')).toBe(target);
    expect(JSON.parse(run(['status', '--json']).stdout).state).toBe('ready');
    expect(existsSync(join(f.data, 'backups'))).toBe(false);
    const checked = docker(['exec', '-T', 'mysql', 'sh', '-lc',
      'mysql -N -u"$MYSQL_USER" -p"$MYSQL_PASSWORD" "$MYSQL_DATABASE" -e "SELECT value FROM smoke_data; SELECT COUNT(*) FROM smoke_migration;"']);
    expect(checked.status, checked.stderr).toBe(0);
    expect(checked.stdout.trim()).toBe('42\n0');
    expect(run(['stop']).status).toBe(0);
    expect(run(['start']).status).toBe(0);
  } finally {
    const cleanup = docker(['--profile', '*', 'down', '--volumes', '--rmi', 'local']);
    expect(cleanup.status, cleanup.stderr).toBe(0);
  }
}, 240000);
