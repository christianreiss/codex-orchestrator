import { readFileSync } from 'node:fs';
import yaml from 'js-yaml';
import { describe, expect, it } from 'vitest';

interface Service {
  read_only?: boolean;
  init?: boolean;
  network_mode?: string;
  cap_drop?: string[];
  security_opt?: string[];
  tmpfs?: string[];
  pids_limit?: number;
  mem_limit?: string;
  cpus?: number | string;
  logging?: { driver: string; options: Record<string, string> };
  networks?: string[];
  ports?: string[];
  cap_add?: string[];
  profiles?: string[];
  image?: string;
  volumes?: string[];
  environment?: Record<string, string>;
}

const compose = yaml.load(readFileSync(new URL('../../../../docker-compose.yml', import.meta.url), 'utf8')) as {
  services: Record<string, Service>;
};
const service = (name: string): Service => compose.services[name]!;

describe('container confinement', () => {
  it.each(['api', 'media-worker', 'slop-worker', 'auth-runner', 'auth-login', 'chat-runner', 'chat-voice'])(
    '%s has a read-only root, no capabilities and no way to gain privileges',
    (name) => {
      expect(service(name).read_only).toBe(true);
      expect(service(name).cap_drop).toEqual(['ALL']);
      expect(service(name).security_opt).toEqual(['no-new-privileges:true']);
    },
  );

  it.each(['auth-runner', 'auth-login', 'chat-runner'])('%s, which runs vendor CLIs with credentials, is bounded', (name) => {
    expect(service(name).pids_limit).toBeGreaterThan(0);
    expect(service(name).mem_limit).toBeTruthy();
    expect(service(name).cpus).toBeTruthy();
    expect(service(name).tmpfs).toContain('/tmp:size=64m,mode=1777');
    expect(service(name).environment!.HOME).toBe('/tmp');
  });

  it('gives the runner homes their own private space', () => {
    // One request may carry RUNNER_MAX_IMAGE_TOTAL_BYTES (32 MB) of images, so
    // the 64 MB Docker gives /dev/shm by default do not last for two.
    expect(service('auth-runner').environment!.RUNNER_HOME_PARENT).toBe('/runs');
    expect(service('auth-runner').tmpfs).toContain('/runs:size=1g,mode=0700,uid=65534,gid=65534');
  });

  it('passes the probe model under a name no older .env carries a retired model in', () => {
    const app = readFileSync(new URL('../../../../runner/codex.py', import.meta.url), 'utf8');
    const fallback = /getenv\("RUNNER_CODEX_PROBE_MODEL", "([^"]+)"\)/.exec(app)![1];
    expect(service('auth-runner').environment!.RUNNER_CODEX_PROBE_MODEL).toBe(
      `\${AUTH_RUNNER_CODEX_PROBE_MODEL:-${fallback}}`,
    );
  });

  it('keeps the browser, which opens foreign websites, away from everything but the API', () => {
    const browser = service('browser');
    const together = Object.entries(compose.services).filter(([, other]) => other.networks?.some((network) => browser.networks!.includes(network))).map(([name]) => name);
    expect(together.sort()).toEqual(['api', 'browser']);
    expect(browser.profiles).toEqual(['browser']);
    // Its agent port has no login, so it is never published, not even on loopback.
    expect(browser.ports).toBeUndefined();
    expect(browser.cap_drop).toEqual(['ALL']);
    expect(browser.cap_add).toEqual(['CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'KILL', 'SETGID', 'SETUID']);
    expect(browser.security_opt).toEqual(['no-new-privileges:true', 'seccomp=./browser/seccomp.json']);
    expect([browser.mem_limit, browser.cpus, browser.pids_limit].every(Boolean)).toBe(true);
    // The token and the agents' files are read-only for it, and it sees nothing else of the store.
    expect(browser.volumes!.filter((volume) => volume.includes('/store'))).toEqual([expect.stringMatching(/\/store\/browser:\/run\/iris:ro$/)]);
    expect(browser.image).toMatch(/^ghcr\.io\/browseros-ai\/neo-sdk:[\w.-]+@sha256:[0-9a-f]{64}$/);
  });

  it('gives programs a model wrote no network, no secret and no path but the socket', () => {
    const sandbox = service('chat-sandbox');
    expect(sandbox).toMatchObject({ network_mode: 'none', read_only: true, init: true, cap_drop: ['ALL'], security_opt: ['no-new-privileges:true'], volumes: ['chat_sandbox_run:/run/sandbox'] });
    // For the supervisor only: a user per job, and the end of that user's processes.
    expect(sandbox.cap_add).toEqual(['CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'KILL', 'SETGID', 'SETUID']);
    expect([sandbox.environment, sandbox.ports, sandbox.networks]).toEqual([undefined, undefined, undefined]);
    expect([sandbox.mem_limit, sandbox.cpus, sandbox.pids_limit].every(Boolean)).toBe(true);
    const sharing = Object.entries(compose.services).filter(([, other]) => other.volumes?.some((volume) => volume.startsWith('chat_sandbox_run:'))).map(([name]) => name);
    expect(sharing.sort()).toEqual(['api', 'chat-sandbox']);
  });

  it('keeps the voice apart from everything but its socket', () => {
    const voice = service('chat-voice'), all = Object.entries(compose.services);
    expect(voice).toMatchObject({ networks: ['chat_voice'], volumes: ['chat_voice_run:/run/voice', 'chat_voice_models:/models'] });
    expect([voice.environment, voice.ports, voice.cap_add]).toEqual([undefined, undefined, undefined]);
    expect([voice.mem_limit, voice.pids_limit].every(Boolean)).toBe(true);
    expect(all.filter(([, other]) => other.networks?.includes('chat_voice')).map(([name]) => name)).toEqual(['chat-voice']);
    expect(all.filter(([, other]) => other.volumes?.some((volume) => volume.startsWith('chat_voice_run:'))).map(([name]) => name).sort()).toEqual(['api', 'chat-voice']);
  });

  it('tells the API the networks of browser and chat, so it never believes forwarded headers from there', () => {
    const { networks } = yaml.load(readFileSync(new URL('../../../../docker-compose.yml', import.meta.url), 'utf8')) as { networks: Record<string, { ipam: { config: Array<{ subnet: string; gateway: string }> } }> };
    const [browser, chat] = ['browser', 'chat'].map((name) => networks[name]!.ipam.config[0]!);
    expect(service('api').environment).toMatchObject({ SIDECAR_SUBNETS: `${browser!.subnet},${chat!.subnet}`, SIDECAR_GATEWAYS: `${browser!.gateway},${chat!.gateway}` });
  });

  it('runs the browser sandboxed, without the image\'s CAPTCHA keys and without a record of what was typed', () => {
    const env = service('browser').environment!;
    expect(env).toMatchObject({ NEO_SANDBOX: 'true', NEO_CLEAR_SESSIONS: 'true', BROWSEROS_CAPSOLVER_API_KEY_FILE: '', BROWSEROS_2CAPTCHA_API_KEY_FILE: '' });
    // Its own user, in the API's group: that opens the host socket and nothing of the API's private files.
    expect([env.PUID, env.PGID, env.NEO_HOST_GID]).toEqual(['10002', '10001', '10001']);
    const settings = JSON.parse(readFileSync(new URL('../../../../browser/settings.json', import.meta.url), 'utf8'));
    expect(settings).toMatchObject({ trace: { values: 'off', screenshots: 'off' }, tabs: { scope: 'task' } });
    const seccomp = JSON.parse(readFileSync(new URL('../../../../browser/seccomp.json', import.meta.url), 'utf8'));
    expect(seccomp.defaultAction).toBe('SCMP_ACT_ERRNO');
    expect(seccomp.syscalls.at(-1)).toMatchObject({ names: ['chroot', 'clone', 'unshare'], action: 'SCMP_ACT_ALLOW' });
  });

  it.each(Object.keys(compose.services))('%s cannot fill the disk with its log', (name) => {
    expect(service(name).logging).toEqual({
      driver: 'json-file',
      options: { 'max-size': '10m', 'max-file': '3' },
    });
  });
});
