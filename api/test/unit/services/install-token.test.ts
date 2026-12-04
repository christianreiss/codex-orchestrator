import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildInstallerLauncher,
  buildInstallerScript,
  buildSeedAuthScript,
  shellErrorScript,
  tokenExpired,
} from '../../../src/services/install-token.js';

describe('install-token: tokenExpired', () => {
  it('treats unset as expired', () => {
    expect(tokenExpired(null)).toBe(true);
    expect(tokenExpired(undefined)).toBe(true);
  });
  it('treats parsable past timestamps as expired', () => {
    expect(tokenExpired('1999-01-01T00:00:00Z')).toBe(true);
  });
  it('treats future timestamps as fresh', () => {
    const fut = new Date(Date.now() + 60_000).toISOString();
    expect(tokenExpired(fut)).toBe(false);
  });
  it('treats unparseable input as expired', () => {
    expect(tokenExpired('not a date')).toBe(true);
  });
});

describe('install-token: shell builders', () => {
  it('builds a codex installer that writes config before installing the wrapper binary', () => {
    const out = buildInstallerScript({
      fqdn: 'host.example.com',
      apiKey: 'sk-codex-deadbeef',
      baseUrl: 'https://orchestrator.example.com',
      engine: 'codex',
    });
    expect(out).toContain('#!/bin/sh');
    expect(out).toContain('host.example.com');
    expect(out).toContain('sk-codex-deadbeef');
    expect(out).toContain('/wrapper/v2/config?engine=codex');
    expect(out).toContain('-H "X-API-Key: $HOST_API_KEY"');
    expect(out).toContain('CODEX_INSTALL_CURL_INSECURE=${CODEX_INSTALL_CURL_INSECURE:-0}');
    expect(out).toContain('curl $CURL_INSECURE_FLAG -fsSL');
    expect(out).toContain('CODEX_CONFIG_PATH=${CDX_CONFIG_PATH:-$CONFIG_HOME/codex-orchestrator/cdx.json}');
    expect(out).toContain("INSTALL_LABEL='Codex'");
    expect(out).toContain('ui_result_ok "READY"');
    // One common host schedule and tick bootstrap every enabled persona.
    expect(out).toContain('"$TARGET_BIN" cron install --minimal');
    expect(out).toContain('"$TARGET_BIN" cron run --minimal');
    // strip trailing slashes on baseUrl
    expect(out).not.toContain("baseUrl '''https://orchestrator.example.com/");
  });

  it('defaults installer-internal curls to -k for curl-insecure hosts', () => {
    const out = buildInstallerScript({
      fqdn: 'host.example.com',
      apiKey: 'sk-codex-deadbeef',
      baseUrl: 'https://orchestrator.example.com',
      engine: 'codex',
      allowInsecure: true,
    });
    expect(out).toContain('CODEX_INSTALL_CURL_INSECURE=${CODEX_INSTALL_CURL_INSECURE:-1}');
    expect(out).toContain('CURL_INSECURE_FLAG=-k');
    expect(out).toContain('curl $CURL_INSECURE_FLAG -fsSL');
  });

  it('builds a Claude installer with managed Node/npm preflight', () => {
    const out = buildInstallerScript({
      fqdn: 'h.example.com',
      apiKey: 'sk-claude-foo',
      baseUrl: 'https://o.example/',
      engine: 'claude',
    });
    expect(out).toContain('NEEDS_CLAUDE=1');
    expect(out).toContain('ensure_claude_prerequisites');
    expect(out).toContain('npm@10.9.2');
    expect(out).toContain('CLAUDE_CONFIG_PATH=${CLX_CONFIG_PATH:-$CONFIG_HOME/codex-orchestrator/clx.json}');
    expect(out).toContain('HAS_CLAUDE=1');
  });

  it('builds a complete dual-engine installer from the host engine list', () => {
    const out = buildInstallerScript({
      fqdn: 'both.example.com',
      apiKey: 'sk-both-foo',
      baseUrl: 'https://o.example/',
      engine: 'codex',
      enginesList: ['codex', 'claude'],
    });
    expect(out).toContain("INSTALL_LABEL='Codex + Claude'");
    expect(out).toContain('HAS_CODEX=1');
    expect(out).toContain('HAS_CLAUDE=1');
    expect(out).toContain('/wrapper/v2/config?engine=codex');
    expect(out).toContain('/wrapper/v2/config?engine=claude');
    expect(out).toContain('identities = {(entry["version"], entry["sha256"]) for entry in entries}');
    expect(out).toContain('ui_hint_cmd cdx run "Start Codex"');
    expect(out).toContain('ui_hint_cmd clx run "Start Claude Code"');
    expect(out).not.toContain('Done. Try:');
  });

  it('rejects missing fqdn or api key', () => {
    expect(() =>
      buildInstallerScript({ fqdn: '', apiKey: 'sk', baseUrl: 'https://x', engine: 'codex' }),
    ).toThrow();
    expect(() =>
      buildInstallerScript({ fqdn: 'a', apiKey: '', baseUrl: 'https://x', engine: 'codex' }),
    ).toThrow();
  });

  it('builds the seed script with the right POST URL', () => {
    const out = buildSeedAuthScript({
      baseUrl: 'https://o.example.com/',
      token: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
      engine: 'codex',
    });
    expect(out).toContain('/seed/v2/auth/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee');
    expect(out).toContain('$HOME/.codex/auth.json');
  });

  it('builds a claude seed script targeting credentials.json', () => {
    const out = buildSeedAuthScript({
      baseUrl: 'https://o.example.com',
      token: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
      engine: 'claude',
    });
    expect(out).toContain('$HOME/.claude/.credentials.json');
  });

  it('builds a Grok seed script that logs in to an isolated home instead of copying ~/.grok', () => {
    const out = buildSeedAuthScript({ baseUrl: 'https://o.example.com', token: 'test-token', engine: 'grok' });
    expect(out).toContain('seed-auth uploader (grok)');
    expect(out).toContain('/seed/v2/auth/test-token');
    // A copied live login would leave two refreshers on one rotating token chain.
    expect(out).not.toContain('$HOME/.grok/auth.json');
    expect(out).toContain("tempfile.mkdtemp(prefix='cgx-seed-')");
    expect(out).toContain("env.update(GROK_HOME=private, GROK_AUTH_PATH=private + '/auth.json'");
    expect(out).toContain("[binary, 'login', '--device-auth']");
    expect(out).toContain('os.fork()');
    expect(out).toContain('os.read(ack_read, 1)');
    expect(out).toContain('python3 is required');
    expect(out).toContain('GROK_SEED_AUTH_PATH');
  });

  it('runs the Grok seed login in a throwaway home, uploads it, and erases it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'grok-seed-'));
    try {
      const bin = join(dir, 'bin');
      const home = join(dir, 'home');
      mkdirSync(bin);
      mkdirSync(home);
      const log = join(dir, 'log');
      // Stub native login: writes the scope map where GROK_AUTH_PATH points.
      writeFileSync(join(bin, 'grok'), `#!/bin/sh
echo "grok $* home=$GROK_HOME auth=$GROK_AUTH_PATH apikey=\${GROK_API_KEY:-unset} dpop=\${GROK_LOGIN_DPOP:-unset} upgrade=\${GROK_LOGIN_DPOP_UPGRADE:-unset}" >> ${log}
printf '{"scope":{"auth_mode":"oidc"}}' > "$GROK_AUTH_PATH"
`);
      // Stub curl: records the uploaded file and its body, then answers.
      writeFileSync(join(bin, 'curl'), `#!/bin/sh
out=
for a in "$@"; do case "$prev" in -o) out=$a;; --data-binary) echo "upload $a $(cat "\${a#@}")" >> ${log};; esac; prev=$a; done
echo "url $a" >> ${log}
printf '{"status":"ok"}' > "$out"
printf 200
`);
      chmodSync(join(bin, 'grok'), 0o755);
      chmodSync(join(bin, 'curl'), 0o755);
      const script = join(dir, 'seed.sh');
      writeFileSync(script, buildSeedAuthScript({ baseUrl: 'https://o.example.com', token: 'tok', engine: 'grok' }));
      const env = { PATH: `${bin}:/usr/bin:/bin`, HOME: home, TMPDIR: dir, GROK_API_KEY: 'must-not-leak', GROK_LOGIN_DPOP: '1' };
      const out = execFileSync('sh', [script], { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] });
      expect(out).toContain('Upload accepted (HTTP 200).');
      const lines = readFileSync(log, 'utf8');
      const seedHome = /home=(\S+) /.exec(lines)?.[1] ?? '';
      expect(lines).toContain('grok login --device-auth');
      expect(lines).toContain('apikey=unset');
      expect(lines).toContain('dpop=0 upgrade=0');
      expect(lines).toContain(`auth=${seedHome}/auth.json`);
      expect(lines).toContain(`upload @${seedHome}/auth.json {"scope":{"auth_mode":"oidc"}}`);
      expect(lines).toContain('url https://o.example.com/seed/v2/auth/tok');
      expect(seedHome.startsWith(dir)).toBe(true);
      expect(existsSync(seedHome)).toBe(false); // erased after upload

      // Explicit opt-in uploads an existing file and never runs a login.
      rmSync(log);
      const existing = join(dir, 'existing.json');
      writeFileSync(existing, '{"existing":true}');
      const optIn = execFileSync('sh', [script], { encoding: 'utf8', env: { ...env, GROK_SEED_AUTH_PATH: existing }, stdio: ['ignore', 'pipe', 'pipe'] });
      expect(optIn).toContain('Upload accepted (HTTP 200).');
      const second = readFileSync(log, 'utf8');
      expect(second).not.toContain('grok login');
      expect(second).toContain(`upload @${existing} {"existing":true}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(['login', 'upload'])('cleans dedicated seed after SIGKILL during %s while preserving a live FD-closing child', async phase => {
    const dir = mkdtempSync(join(tmpdir(), 'grok-seed-kill-'));
    let nativePid = 0;
    const bin = join(dir, 'bin'); mkdirSync(bin);
    const ready = join(dir, 'ready'); const script = join(dir, 'seed.sh');
    const fixture = `#!/usr/bin/python3
import json, os, time
from pathlib import Path
for fd in range(3, 256):
    try: os.close(fd)
    except OSError: pass
Path(os.environ['GROK_AUTH_PATH']).write_text('test-secret')
Path(os.environ['READY']).write_text(json.dumps({'pid': os.getpid(), 'home': os.environ['GROK_HOME']}))
time.sleep(30)
`;
    writeFileSync(join(bin, 'grok'), phase === 'login' ? fixture : '#!/bin/sh\necho test-secret > "$GROK_AUTH_PATH"\n', { mode: 0o755 });
    writeFileSync(join(bin, 'curl'), fixture, { mode: 0o755 });
    writeFileSync(script, buildSeedAuthScript({ baseUrl: 'https://o.example.com', token: 'tok', engine: 'grok' }));
    const child = spawn('sh', [script], { env: { PATH: `${bin}:/usr/bin:/bin`, HOME: dir, TMPDIR: dir, READY: ready }, stdio: 'ignore' });
    const ended = new Promise<void>(resolve => child.on('close', () => resolve()));
    const waitFor = async (fn: () => boolean) => {
      const until = Date.now() + 4000;
      while (!fn() && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 20));
      expect(fn()).toBe(true);
    };
    try {
      await waitFor(() => existsSync(ready));
      const record = JSON.parse(readFileSync(ready, 'utf8')); nativePid = record.pid;
      child.kill('SIGKILL'); await ended;
      await new Promise(resolve => setTimeout(resolve, 150));
      expect(existsSync(join(record.home, 'auth.json'))).toBe(true);
      process.kill(nativePid, 'SIGKILL'); nativePid = 0;
      await waitFor(() => !existsSync(record.home));
    } finally {
      child.kill('SIGKILL');
      if (nativePid) process.kill(nativePid, 'SIGKILL');
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects an invalid seed base URL', () => {
    expect(() => buildSeedAuthScript({ baseUrl: 'https:', token: 'x', engine: 'codex' })).toThrow();
  });
});

describe('install-token: shellErrorScript', () => {
  it('emits an echo+exit shell snippet that escapes double quotes', () => {
    const s = shellErrorScript('boom "danger"');
    expect(s).toContain('echo "boom \\"danger\\"" >&2');
    expect(s).toContain('exit 1');
  });
});

describe('install-token: credential-free installer launcher', () => {
  const installUrl = 'https://o.example/install/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

  // A PATH holding only what the launcher needs, so python3 can be absent.
  function runLauncher(opts: { python3: boolean; binWritable?: boolean; stageExit?: number }) {
    const dir = mkdtempSync(join(tmpdir(), 'cxx-launcher-'));
    try {
      const bin = join(dir, 'bin');
      mkdirSync(bin);
      for (const tool of ['sh', 'mkdir', 'mktemp', 'rm', 'cat', 'uname']) {
        symlinkSync(execFileSync('sh', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).trim(), join(bin, tool));
      }
      if (opts.python3) {
        writeFileSync(join(bin, 'python3'), '#!/bin/sh\nexit 0\n');
        chmodSync(join(bin, 'python3'), 0o755);
      }
      const log = join(dir, 'curl.log');
      const stageExit = opts.stageExit ?? 0;
      // Stub curl: records its argv and writes a stage-two script to -o.
      writeFileSync(join(bin, 'curl'), `#!/bin/sh
echo "$*" >> ${log}
out=
for a in "$@"; do if [ "\${prev:-}" = "-o" ]; then out=$a; fi; prev=$a; done
printf 'echo stage-two-ran\\nexit ${stageExit}\\n' > "$out"
`);
      chmodSync(join(bin, 'curl'), 0o755);
      const tmp = join(dir, 'tmp');
      mkdirSync(tmp);
      const script = join(dir, 'launcher.sh');
      writeFileSync(script, buildInstallerLauncher({ fqdn: 'launch.example', engine: 'codex', installUrl, allowInsecure: true }));
      const binDir = opts.binWritable === false ? '/proc/cxx-not-writable/bin' : join(dir, 'install-bin');
      const result = spawnSync(join(bin, 'sh'), [script], {
        encoding: 'utf8',
        env: { PATH: bin, HOME: dir, TMPDIR: tmp, BIN_DIR: binDir },
      });
      return {
        ...result,
        curlCalls: existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : [],
        leftovers: readdirSync(tmp),
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it('carries no credential and claims the installer with a POST to the given URL', () => {
    const out = buildInstallerLauncher({ fqdn: 'launch.example', engine: 'claude', installUrl });
    expect(out).toContain(`INSTALL_URL='${installUrl}'`);
    expect(out).toContain('-X POST "$INSTALL_URL"');
    expect(out).toContain('CODEX_INSTALL_CURL_INSECURE=${CODEX_INSTALL_CURL_INSECURE:-0}');
    expect(out).not.toContain('HOST_API_KEY');
    expect(out).not.toContain('X-API-Key');
  });

  it('stops before claiming when python3 is missing and says the installer is still usable', () => {
    const r = runLauncher({ python3: false });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('python3 is required');
    expect(r.stderr).toContain('NOT consumed');
    expect(r.curlCalls).toEqual([]);
  });

  it('stops before claiming when the bin directory cannot be created', () => {
    const r = runLauncher({ python3: true, binWritable: false });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('is not writable and sudo -n is unavailable');
    expect(r.curlCalls).toEqual([]);
  });

  it.each([0, 3])('claims once after preflight, runs stage two, removes it and passes on exit %i', stageExit => {
    const r = runLauncher({ python3: true, stageExit });
    expect(r.status).toBe(stageExit);
    expect(r.stdout).toContain('stage-two-ran');
    expect(r.curlCalls).toHaveLength(1);
    expect(r.curlCalls[0]).toContain(`-k -fsSL -X POST ${installUrl} -o `);
    expect(r.leftovers).toEqual([]);
  });
});
