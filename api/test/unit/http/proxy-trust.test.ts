import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { makeClientIpPlugin } from '../../../src/http/plugins/client-ip.js';
import { proxyTrust, publicBaseUrl, trustProxyOption } from '../../../src/http/proxy-trust.js';
import { loadTestEnv } from '../../helpers/test-keyring.js';
import type { Env } from '../../../src/env.js';

const PROXY = '10.1.2.3';
const STRANGER = '192.0.2.55';
const FORWARDED = {
  'x-forwarded-for': '198.51.100.9',
  'x-forwarded-proto': 'https',
  'x-forwarded-host': 'fleet.example.test',
};

async function seen(peer: string, headers: Record<string, string>, settings: Partial<Env>) {
  const env = { ...loadTestEnv(), ...settings } as Env;
  const app = Fastify({ trustProxy: trustProxyOption(env) });
  await app.register(makeClientIpPlugin(env));
  app.get('/', async (req) => ({ ip: req.clientIp, base: publicBaseUrl(req, undefined) }));
  const response = await app.inject({ url: '/', remoteAddress: peer, headers: { host: 'internal:8080', ...headers } });
  await app.close();
  return response.json() as { ip: string; base: string };
}

describe('one proxy rule for address, protocol and host', () => {
  const on = { TRUST_X_FORWARDED: true, TRUSTED_PROXY_CIDRS: '10.0.0.0/8' };
  const sidecars = { SIDECAR_SUBNETS: '10.9.0.0/24,10.9.1.0/24', SIDECAR_GATEWAYS: '10.9.0.1,10.9.1.1' };
  const direct = (ip: string) => ({ ip, base: 'http://internal:8080' });
  const forwarded = { ip: '198.51.100.9', base: 'https://fleet.example.test' };
  it.each([
    ['trusted peer, headers', PROXY, FORWARDED, on, forwarded],
    ['trusted peer as a mapped address, headers', `::ffff:${PROXY}`, FORWARDED, on, forwarded],
    ['trusted peer, no headers', PROXY, {}, on, direct(PROXY)],
    ['untrusted peer, headers', STRANGER, FORWARDED, on, direct(STRANGER)],
    ['untrusted peer, no headers', STRANGER, {}, on, direct(STRANGER)],
    ['a client that sent the header itself', PROXY, { ...FORWARDED, 'x-forwarded-for': '203.0.113.1, 198.51.100.9' }, on, forwarded],
    ['two own proxies in a row', PROXY, { ...FORWARDED, 'x-forwarded-for': '203.0.113.1, 198.51.100.9, 10.9.9.9' }, on, forwarded],
    ['a client inside the own network', PROXY, { 'x-forwarded-for': '10.7.7.7' }, on, direct('10.7.7.7')],
    ['switch off', PROXY, FORWARDED, { ...on, TRUST_X_FORWARDED: false }, direct(PROXY)],
    ['no network configured', PROXY, FORWARDED, { ...on, TRUSTED_PROXY_CIDRS: '' }, direct(PROXY)],
    ['the bundled browser inside a wide list', '10.9.0.2', FORWARDED, { ...on, ...sidecars }, direct('10.9.0.2')],
    ['the chat runner inside a wide list', '10.9.1.2', FORWARDED, { ...on, ...sidecars }, direct('10.9.1.2')],
    ['a proxy on the server, seen through the browser network', '10.9.0.1', FORWARDED, { ...on, ...sidecars }, forwarded],
  ])('%s', async (_name, peer, headers, settings, expected) => {
    expect(await seen(peer, headers as Record<string, string>, settings)).toEqual(expected);
  });

  it('prefers the configured public URL and drops its trailing slash', () => {
    expect(publicBaseUrl({ protocol: 'http', host: 'internal' }, 'https://fleet.example.test/')).toBe('https://fleet.example.test');
  });
});

describe('the boot warning', () => {
  it.each([
    [{ TRUST_X_FORWARDED: false, TRUSTED_PROXY_CIDRS: '' }, null],
    [{ TRUST_X_FORWARDED: true, TRUSTED_PROXY_CIDRS: '10.0.0.0/8' }, null],
    [{ TRUST_X_FORWARDED: true, TRUSTED_PROXY_CIDRS: '' }, /names no valid network/],
    [{ TRUST_X_FORWARDED: true, TRUSTED_PROXY_CIDRS: '10.0.0.1' }, /names no valid network/],
    [{ TRUST_X_FORWARDED: true, TRUSTED_PROXY_CIDRS: '10.0.0.0/8,proxy' }, /ignored.*: proxy$/],
  ])('%j', async (settings, problem) => {
    const found = proxyTrust(settings).problem;
    if (problem) expect(found).toMatch(problem);
    else expect(found).toBeNull();
    const app = Fastify();
    const warn = vi.spyOn(app.log, 'warn');
    await app.register(makeClientIpPlugin({ ...loadTestEnv(), ...settings } as Env));
    await app.ready();
    expect(warn).toHaveBeenCalledTimes(problem ? 1 : 0);
    await app.close();
  });
});
