import { describe, expect, it } from 'vitest';
import { registerAdminSettingsRoutes } from '../../../src/routes/admin/settings/index.js';
import type { RouteContext } from '../../../src/routes/index.js';
import { buildRouteApp } from '../../helpers/build-route-app.js';
import { createDbFake } from '../../helpers/db-fake.js';

/**
 * One bad-type request per settings route. The console sends typed JSON, but a
 * wrong type must come back as a 422 that names the field, never as a 500 and
 * never as a silent write.
 */
async function buildApp() {
  const app = await buildRouteApp();
  await registerAdminSettingsRoutes(app, {
    db: createDbFake() as never,
    env: {} as never,
    keyring: {} as never,
  } as RouteContext);
  return app;
}

const BAD: Array<{ method: 'POST' | 'PUT'; url: string; payload: unknown; param: string }> = [
  { method: 'POST', url: '/admin/api/state', payload: { disabled: 'maybe' }, param: 'disabled' },
  { method: 'POST', url: '/admin/cdx-silent', payload: { silent: {} }, param: 'silent' },
  { method: 'POST', url: '/admin/api-keys-in-chat', payload: { enabled: [] }, param: 'enabled' },
  { method: 'POST', url: '/admin/model-tier-check', payload: { enabled: 'x' }, param: 'enabled' },
  { method: 'POST', url: '/admin/model-tiers', payload: { tiers: 'x' }, param: 'tiers' },
  { method: 'POST', url: '/admin/subagent-model-selection', payload: { enabled: 7 }, param: 'enabled' },
  { method: 'POST', url: '/admin/agents-generation-mode', payload: { mode: 5 }, param: 'mode' },
  { method: 'POST', url: '/admin/address-form', payload: { form: 3 }, param: 'form' },
  { method: 'POST', url: '/admin/theme', payload: { theme: 3 }, param: 'theme' },
  { method: 'POST', url: '/admin/reverse-dns', payload: { enabled: 'x' }, param: 'enabled' },
  { method: 'POST', url: '/admin/auto-update', payload: { enabled: 'x' }, param: 'enabled' },
  { method: 'POST', url: '/admin/insecure-approval', payload: { enabled: 'x' }, param: 'enabled' },
  { method: 'POST', url: '/admin/claude-account-dialog', payload: { enabled: 'yes' }, param: 'enabled' },
  { method: 'POST', url: '/admin/claude-own-memory', payload: { enabled: 'yes' }, param: 'enabled' },
  { method: 'POST', url: '/admin/claude-feedback-survey', payload: {}, param: 'enabled' },
  { method: 'PUT', url: '/admin/model-policy/codex', payload: { latest_only: 'x' }, param: 'latest_only' },
  { method: 'POST', url: '/admin/codex-version', payload: { selection: 5 }, param: 'selection' },
  { method: 'POST', url: '/admin/claude/version', payload: { selection: 5 }, param: 'selection' },
  { method: 'POST', url: '/admin/grok/version', payload: { selection: 5 }, param: 'selection' },
  { method: 'POST', url: '/admin/kimi/version', payload: { selection: 5 }, param: 'selection' },
  { method: 'POST', url: '/admin/quota-mode', payload: { hard_fail: 'x' }, param: 'hard_fail' },
  { method: 'POST', url: '/admin/quota-mode', payload: { hard_fail: true, limit_percent: 'abc' }, param: 'limit_percent' },
  { method: 'POST', url: '/admin/quota-mode', payload: { hard_fail: true, week_partition: 9 }, param: 'week_partition' },
  // `off` turns partitioning off; `0` is refused (docs/interface-api.md).
  { method: 'POST', url: '/admin/quota-mode', payload: { hard_fail: true, week_partition: 0 }, param: 'week_partition' },
  { method: 'POST', url: '/admin/prune-policy', payload: { inactivity_days: 'abc' }, param: 'inactivity_days' },
  { method: 'POST', url: '/admin/prune-policy/preview', payload: { inactivity_days: 'abc' }, param: 'inactivity_days' },
  { method: 'POST', url: '/admin/prune-policy/preview', payload: { inactivity_days: 61 }, param: 'inactivity_days' },
  { method: 'POST', url: '/admin/communicator/api-version', payload: { min_api: 'abc' }, param: 'min_api' },
  { method: 'POST', url: '/admin/api/surfaces/nope', payload: {}, param: 'surface' },
  { method: 'POST', url: '/admin/api/surfaces/grok', payload: { disabled: 'x' }, param: 'disabled' },
  { method: 'POST', url: '/admin/api/surfaces/grok', payload: {}, param: 'backend' },
  { method: 'POST', url: '/admin/claude/settings', payload: { default_model: 'bogus' }, param: 'default_model' },
  { method: 'POST', url: '/admin/claude/settings', payload: { max_tokens: 'x' }, param: 'max_tokens' },
];

describe('settings routes reject a wrong type with a 422 naming the field', () => {
  it.each(BAD)('$method $url $payload -> $param', async ({ method, url, payload, param }) => {
    const app = await buildApp();
    const res = await app.inject({ method, url, payload: payload as never });
    expect(res.statusCode).toBe(422);
    const body = JSON.parse(res.payload) as { status: string; code: string; message: string };
    expect(body).toMatchObject({ status: 'error', code: 'validation_failed' });
    expect(body.message).toContain(param);
    await app.close();
  });

  it('reads a non-numeric response-verbosity level as 0, as before', async () => {
    const app = await buildApp();
    const res = await app.inject({ method: 'POST', url: '/admin/response-verbosity', payload: { level: 'abc' } });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.payload)).toMatchObject({ level: 0 });
    await app.close();
  });

  it('answers a non-object body like an empty one', async () => {
    const app = await buildApp();
    const res = await app.inject({ method: 'POST', url: '/admin/cdx-silent', payload: '"text"', headers: { 'content-type': 'application/json' } });
    expect(res.statusCode).toBe(422);
    expect(JSON.parse(res.payload).message).toContain('silent');
    await app.close();
  });
});

describe('engine-valued paths', () => {
  it('names every engine when the engine of a model policy is wrong', async () => {
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: '/admin/model-policy/gemini' });
    expect(res.statusCode).toBe(422);
    expect(JSON.parse(res.payload).message).toBe('engine must be "codex", "claude", "grok" or "kimi"');
    await app.close();
  });
});
