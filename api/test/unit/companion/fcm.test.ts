/**
 * FCM HTTP v1 transport: service-account sign-in, bearer caching and the
 * send outcomes the push owner relies on. `definitelyNotSent` decides whether
 * a failed push may be retried without risking a duplicate notification, so
 * every failure class is pinned here. The network is a stubbed `fetch`.
 */
import { createVerify, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { FcmSendError, FcmTransport } from '../../../src/services/companion/fcm.js';
import type { Env } from '../../../src/env.js';

const PROJECT = 'fixture-project';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SEND_URL = `https://fcm.googleapis.com/v1/projects/${PROJECT}/messages:send`;
const ACCESS = 'fixture-access-token';
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PRIVATE_PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'fcm-test-'));
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function credentialFile(name: string, body: unknown): string {
  const path = join(dir, name);
  writeFileSync(path, typeof body === 'string' ? body : JSON.stringify(body));
  return path;
}
const goodCredential = () =>
  credentialFile('service-account.json', {
    client_email: 'push@fixture-project.example',
    private_key: PRIVATE_PEM,
    project_id: PROJECT,
  });

function envFor(credentialPath: string | undefined, projectId: string | null = PROJECT): Env {
  return { COMPANION_FIREBASE_CREDENTIAL_FILE: credentialPath, COMPANION_FIREBASE_PROJECT_ID: projectId ?? undefined } as Env;
}

interface Call {
  url: string;
  init: RequestInit;
}

/** A fetch stub that answers the token and send endpoints from queues and records every call. */
function network(options: { token?: Array<() => Response>; send?: Array<() => Response | Promise<Response>> } = {}) {
  const calls: Call[] = [];
  const tokens = options.token ?? [];
  const sends = options.send ?? [];
  const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init: init ?? {} });
    if (url === TOKEN_URL) {
      const next = tokens.shift();
      return next ? next() : Response.json({ access_token: ACCESS, expires_in: 3600 });
    }
    if (url === SEND_URL) {
      const next = sends.shift();
      return next ? next() : Response.json({ name: 'projects/fixture-project/messages/1' });
    }
    throw new Error(`unexpected request to ${url}`);
  });
  vi.stubGlobal('fetch', fetch);
  return {
    calls,
    tokenCalls: () => calls.filter((c) => c.url === TOKEN_URL),
    sendCalls: () => calls.filter((c) => c.url === SEND_URL),
  };
}

async function sendError(promise: Promise<unknown>): Promise<FcmSendError> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(FcmSendError);
  return error as FcmSendError;
}

describe('FcmTransport configuration', () => {
  it('is configured only with both a credential file and a project id', () => {
    expect(new FcmTransport(envFor(undefined)).configured).toBe(false);
    expect(new FcmTransport(envFor('/run/secrets/fcm.json', null)).configured).toBe(false);
    expect(new FcmTransport(envFor('/run/secrets/fcm.json')).configured).toBe(true);
  });

  it('sends to the project named by the public Firebase config file over the plain project id', async () => {
    const config = credentialFile('google-services.json', {
      project_info: { project_id: PROJECT, project_number: '1' },
      client: [
        {
          client_info: { mobilesdk_app_id: '1:1:android:1', android_client_info: { package_name: 'io.uggs.orchestrator' } },
          api_key: [{ current_key: 'public-api-key' }],
        },
      ],
    });
    const net = network();
    const transport = new FcmTransport({
      COMPANION_FIREBASE_CREDENTIAL_FILE: goodCredential(),
      COMPANION_FIREBASE_CONFIG_FILE: config,
      COMPANION_FIREBASE_PROJECT_ID: 'stale-env-project',
    } as Env);
    await expect(transport.send('t', { kind: 'approval' }, 60)).resolves.toBe('sent');
    expect(net.sendCalls()).toHaveLength(1);
    expect(net.calls.some((c) => c.url.includes('stale-env-project'))).toBe(false);
  });
});

describe('FcmTransport sign-in', () => {
  it('signs an RS256 service-account assertion and sends a data message with the bearer', async () => {
    const net = network();
    const transport = new FcmTransport(envFor(goodCredential()));
    const data = { kind: 'approval', item_id: '7' };
    await expect(transport.send('device-token', data, 120)).resolves.toBe('sent');

    expect(net.tokenCalls()).toHaveLength(1);
    const form = new URLSearchParams(String(net.tokenCalls()[0]!.init.body));
    expect(form.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer');
    const [header, claims, signature] = form.get('assertion')!.split('.');
    expect(JSON.parse(Buffer.from(header!, 'base64url').toString())).toEqual({ alg: 'RS256', typ: 'JWT' });
    const payload = JSON.parse(Buffer.from(claims!, 'base64url').toString()) as Record<string, unknown>;
    expect(payload).toMatchObject({
      iss: 'push@fixture-project.example',
      scope: 'https://www.googleapis.com/auth/firebase.messaging',
      aud: TOKEN_URL,
    });
    expect(Number(payload.exp) - Number(payload.iat)).toBe(3600);
    const verifier = createVerify('RSA-SHA256');
    verifier.update(`${header}.${claims}`);
    expect(verifier.verify(publicKey, Buffer.from(signature!, 'base64url'))).toBe(true);

    const [send] = net.sendCalls();
    expect((send!.init.headers as Record<string, string>).Authorization).toBe(`Bearer ${ACCESS}`);
    expect(JSON.parse(String(send!.init.body))).toEqual({
      message: { token: 'device-token', data, android: { priority: 'HIGH', ttl: '120s' } },
    });
  });

  it('reuses the bearer until shortly before it expires, then signs in again', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-01T00:00:00Z'));
    const net = network();
    const transport = new FcmTransport(envFor(goodCredential()));
    await transport.send('t', { kind: 'read' }, 60);
    await transport.send('t', { kind: 'read' }, 60);
    expect(net.tokenCalls()).toHaveLength(1);
    // The cache ends 60 s before the provider's expiry.
    vi.setSystemTime(new Date('2026-12-01T00:59:01Z'));
    await transport.send('t', { kind: 'read' }, 60);
    expect(net.tokenCalls()).toHaveLength(2);
    expect(net.sendCalls()).toHaveLength(3);
  });

  it('refuses a credential of another Firebase project without contacting anyone', async () => {
    const net = network();
    const path = credentialFile('other-project.json', {
      client_email: 'push@other.example',
      private_key: PRIVATE_PEM,
      project_id: 'another-project',
    });
    const error = await sendError(new FcmTransport(envFor(path)).send('t', { kind: 'approval' }, 60));
    expect(error.definitelyNotSent).toBe(true);
    expect(net.calls).toEqual([]);
  });

  it('reports a missing or unreadable credential file as not sent', async () => {
    const net = network();
    const missing = await sendError(
      new FcmTransport(envFor(join(dir, 'absent.json'))).send('t', { kind: 'approval' }, 60),
    );
    expect(missing.definitelyNotSent).toBe(true);
    const garbage = await sendError(
      new FcmTransport(envFor(credentialFile('garbage.json', 'not json'))).send('t', { kind: 'approval' }, 60),
    );
    expect(garbage.definitelyNotSent).toBe(true);
    expect(net.calls).toEqual([]);
  });

  it('reports a refused sign-in as not sent and never puts key material in the error', async () => {
    const net = network({ token: [() => Response.json({ error: 'invalid_grant' }, { status: 400 })] });
    const error = await sendError(new FcmTransport(envFor(goodCredential())).send('t', { kind: 'approval' }, 60));
    expect(error.definitelyNotSent).toBe(true);
    expect(error.message).toBe('FCM preparation failed before send');
    expect(error.message).not.toContain('PRIVATE KEY');
    expect(net.sendCalls()).toEqual([]);
  });

  it('sends nothing when the pre-send hook refuses', async () => {
    const net = network();
    const transport = new FcmTransport(envFor(goodCredential()));
    const error = await sendError(
      transport.send('t', { kind: 'approval' }, 60, () => {
        throw new Error('claim lost');
      }),
    );
    expect(error.definitelyNotSent).toBe(true);
    expect(net.sendCalls()).toEqual([]);
  });
});

describe('FcmTransport send outcomes', () => {
  it('reports an unregistered device token as invalid so the device token can be dropped', async () => {
    network({
      send: [
        () =>
          Response.json(
            { error: { code: 404, details: [{ '@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError', errorCode: 'UNREGISTERED' }] } },
            { status: 404 },
          ),
      ],
    });
    await expect(new FcmTransport(envFor(goodCredential())).send('stale', { kind: 'approval' }, 60)).resolves.toBe(
      'invalid',
    );
  });

  it.each([400, 403, 404, 429])('treats HTTP %i as a definite refusal', async (status) => {
    network({ send: [() => Response.json({ error: { code: status, details: [] } }, { status })] });
    const error = await sendError(new FcmTransport(envFor(goodCredential())).send('t', { kind: 'approval' }, 60));
    expect(error.definitelyNotSent).toBe(true);
    expect(error.message).toBe(`FCM send HTTP ${status}`);
    expect(error.message).not.toContain(ACCESS);
  });

  it.each([500, 503])('treats HTTP %i as possibly delivered', async (status) => {
    network({ send: [() => new Response('upstream broke', { status })] });
    const error = await sendError(new FcmTransport(envFor(goodCredential())).send('t', { kind: 'approval' }, 60));
    expect(error.definitelyNotSent).toBe(false);
  });

  it('drops the cached bearer after a 401 and signs in again on the next send', async () => {
    const net = network({
      token: [
        () => Response.json({ access_token: 'revoked-access', expires_in: 3600 }),
        () => Response.json({ access_token: ACCESS, expires_in: 3600 }),
      ],
      send: [() => Response.json({ error: { code: 401 } }, { status: 401 })],
    });
    const transport = new FcmTransport(envFor(goodCredential()));
    const error = await sendError(transport.send('t', { kind: 'approval' }, 60));
    expect(error.definitelyNotSent).toBe(true);
    await expect(transport.send('t', { kind: 'approval' }, 60)).resolves.toBe('sent');
    expect(net.tokenCalls()).toHaveLength(2);
    const bearers = net.sendCalls().map((c) => (c.init.headers as Record<string, string>).Authorization);
    expect(bearers).toEqual(['Bearer revoked-access', `Bearer ${ACCESS}`]);
  });

  it('keeps the bearer after a non-auth refusal', async () => {
    const net = network({ send: [() => new Response('quota', { status: 429 })] });
    const transport = new FcmTransport(envFor(goodCredential()));
    await sendError(transport.send('t', { kind: 'approval' }, 60));
    await transport.send('t', { kind: 'approval' }, 60);
    expect(net.tokenCalls()).toHaveLength(1);
  });

  it('does not claim a lost connection during the send was a definite refusal', async () => {
    network({
      send: [
        () => {
          throw new TypeError('fetch failed');
        },
      ],
    });
    const error = await new FcmTransport(envFor(goodCredential())).send('t', { kind: 'approval' }, 60).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(Error);
    expect(error instanceof FcmSendError && error.definitelyNotSent).toBe(false);
  });
});
