import { readFileSync } from 'node:fs';
import yaml from 'js-yaml';
import { describe, expect, it } from 'vitest';

interface Service {
  read_only?: boolean;
  cap_drop?: string[];
  security_opt?: string[];
  tmpfs?: string[];
  pids_limit?: number;
  mem_limit?: string;
  cpus?: number | string;
  logging?: { driver: string; options: Record<string, string> };
  environment?: Record<string, string>;
}

const compose = yaml.load(readFileSync(new URL('../../../../docker-compose.yml', import.meta.url), 'utf8')) as {
  services: Record<string, Service>;
};
const service = (name: string): Service => compose.services[name]!;

describe('container confinement', () => {
  it.each(['api', 'media-worker', 'slop-worker', 'auth-runner', 'auth-login', 'chat-runner'])(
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

  it.each(Object.keys(compose.services))('%s cannot fill the disk with its log', (name) => {
    expect(service(name).logging).toEqual({
      driver: 'json-file',
      options: { 'max-size': '10m', 'max-file': '3' },
    });
  });
});
