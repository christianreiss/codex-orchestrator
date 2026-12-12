import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

/**
 * `.githooks/pre-push` and `scripts/gate.sh` against real Git: a disposable
 * repository, pushed from a linked worktree as agents do. Only the wrappers
 * suite is exercised, because its checks are `make` targets a fixture can stub.
 */
const root = resolve(import.meta.dirname, '../../../..');
const fixtures: string[] = [];
afterEach(() => { for (const dir of fixtures.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'pre-push-gate-'));
  fixtures.push(dir);
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid', GATE_LOG: join(dir, 'log') };
  const raw = (cwd: string, ...args: string[]) => spawnSync('git', ['-C', cwd, ...args], { env, encoding: 'utf8' });
  const git = (cwd: string, ...args: string[]) => {
    const r = raw(cwd, ...args);
    expect(r.status, r.stderr).toBe(0);
    return r.stdout.trim();
  };
  const origin = join(dir, 'clone');
  const work = join(dir, 'worktree');
  const remote = join(dir, 'remote.git');
  mkdirSync(join(origin, 'wrappers'), { recursive: true });
  for (const path of ['.githooks/pre-push', 'scripts/gate.sh', 'scripts/changed-suites.py']) {
    cpSync(join(root, path), join(origin, path));
  }
  mkdirSync(join(origin, '.github'));
  writeFileSync(join(origin, '.github/ci-paths.json'), '{"wrappers": ["wrappers/"]}');
  writeFileSync(join(origin, 'wrappers/Makefile'), [
    '.PHONY: fmt-check vet lint',
    'fmt-check vet lint:',
    '\t@echo "$@ git=$${GIT_DIR:-unset}" >> "$$GATE_LOG"; test "$@" != "$$BROKEN"',
    '',
  ].join('\n'));
  git(dir, 'init', '--bare', '-b', 'main', remote);
  git(dir, 'init', '-b', 'main', origin);
  git(origin, 'config', 'core.hooksPath', '.githooks');
  git(origin, 'remote', 'add', 'origin', remote);
  git(origin, 'add', '.');
  git(origin, 'commit', '-m', 'base');
  git(origin, 'push', '--no-verify', 'origin', 'main');
  git(origin, 'worktree', 'add', '-b', 'task', work);
  const change = (path: string) => {
    writeFileSync(join(work, path), `${Math.random()}\n`);
    git(work, 'add', path);
    git(work, 'commit', '-m', path);
  };
  const ran = () => (existsSync(env.GATE_LOG!) ? readFileSync(env.GATE_LOG!, 'utf8').trim().split('\n') : []);
  return { env, work, origin, git, raw, change, ran };
}

describe('pre-push gate', () => {
  it('checks a changed suite once per commit, without the Git variables of the hook', () => {
    const f = fixture();
    f.change('wrappers/source.go');
    const first = f.raw(f.work, 'push', 'origin', 'HEAD:main');
    expect(first.status, first.stderr).toBe(0);
    // With GIT_DIR set, a test that runs `git commit` in a fixture of its own
    // would commit into the repository being pushed.
    expect(f.ran()).toEqual(['fmt-check git=unset', 'vet git=unset', 'lint git=unset']);
    const again = spawnSync('scripts/gate.sh', ['HEAD~1'], { cwd: f.work, env: f.env, encoding: 'utf8' });
    expect(again.status, again.stderr).toBe(0);
    expect(again.stdout).toContain('already passed for this commit');
    expect(f.ran()).toHaveLength(3);
  });

  it('blocks the push on a failure and still runs the other checks', () => {
    const f = fixture();
    f.change('wrappers/source.go');
    f.env.BROKEN = 'fmt-check';
    const before = f.git(f.work, 'rev-parse', 'origin/main');
    const r = f.raw(f.work, 'push', 'origin', 'HEAD:main');
    expect(r.status).not.toBe(0);
    expect(r.stdout + r.stderr).toContain('failed: wrappers format');
    expect(f.ran()).toHaveLength(3);
    expect(f.git(f.work, 'ls-remote', 'origin', 'main')).toContain(before);
    delete f.env.BROKEN;
    expect(f.raw(f.work, 'push', 'origin', 'HEAD:main').status).toBe(0);
  });

  it('leaves unrelated changes, other branches and tags alone', () => {
    const f = fixture();
    f.change('notes.txt');
    expect(f.raw(f.work, 'push', 'origin', 'HEAD:main').status).toBe(0);
    f.change('wrappers/source.go');
    f.git(f.work, 'tag', 'v1');
    expect(f.raw(f.work, 'push', 'origin', 'HEAD:task', 'v1').status).toBe(0);
    expect(f.ran()).toEqual([]);
  });

  it('refuses to vouch for a commit that is not checked out', () => {
    const f = fixture();
    f.change('wrappers/source.go');
    const r = f.raw(f.origin, 'push', 'origin', 'task:main');
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('is not checked out here');
  });
});
