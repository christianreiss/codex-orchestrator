/**
 * The single route rule of a gateway request: a key that pins its source
 * brings its own fallback; an unpinned key follows both surface defaults.
 */
import { describe, expect, it, vi } from 'vitest';
import type { FastifyRequest } from 'fastify';
import {
  fallbackReason,
  gatewayKeyPins,
  resolveRequestRoute,
  routeFrom,
} from '../../../src/services/gateway-route.js';
import { UpstreamNotSentError } from '../../../src/services/gateway-upstream/not-sent.js';
import { ApiError } from '../../../src/http/errors.js';
import { API_SURFACE_IDS } from '../../../src/services/api-surfaces.js';
import type { ApiFallback, ApiSource, SurfaceRouting } from '../../../src/services/api-surfaces.js';

function surface(source: ApiSource, fallback: ApiFallback) {
  const reads = { source: vi.fn(async () => source), fallback: vi.fn(async () => fallback) };
  return reads;
}

describe('routeFrom', () => {
  const KEYS = [
    [null, null],
    ['emulated', null],
    ['upstream', null],
    ['upstream', 'emulated'],
  ] as const;
  const SURFACES = [
    ['emulated', null],
    ['upstream', null],
    ['upstream', 'emulated'],
  ] as const;

  for (const [keySource, keyFallback] of KEYS) {
    for (const [surfaceSource, surfaceFallback] of SURFACES) {
      it(`key (${keySource}, ${keyFallback}) on surface (${surfaceSource}, ${surfaceFallback})`, async () => {
        const reads = surface(surfaceSource, surfaceFallback);
        const route = await routeFrom({ source: keySource, fallback: keyFallback }, reads);
        if (keySource === null) {
          // Both from the surface; the key's fallback is not consulted.
          expect(route).toEqual({ primary: surfaceSource, fallback: surfaceFallback, pinned: false });
        } else {
          expect(route).toEqual({ primary: keySource, fallback: keyFallback, pinned: true });
          expect(reads.source).not.toHaveBeenCalled();
          expect(reads.fallback).not.toHaveBeenCalled();
        }
      });
    }
  }

  it('ignores a key fallback while the key follows the surface source', async () => {
    expect(await routeFrom({ source: null, fallback: 'emulated' }, surface('upstream', null))).toEqual({
      primary: 'upstream', fallback: null, pinned: false,
    });
  });

  it('ignores a fallback equal to the primary', async () => {
    expect(await routeFrom({ source: 'emulated', fallback: 'emulated' }, surface('upstream', 'emulated'))).toEqual({
      primary: 'emulated', fallback: null, pinned: true,
    });
    // The emulated surface default never reads its fallback row.
    const reads = surface('emulated', 'emulated');
    expect(await routeFrom(null, reads)).toEqual({ primary: 'emulated', fallback: null, pinned: false });
    expect(reads.fallback).not.toHaveBeenCalled();
  });

  it('treats an unknown stored fallback as none and an unknown stored source as 503', async () => {
    expect(await routeFrom({ source: 'upstream', fallback: 'sometimes' }, surface('emulated', null))).toEqual({
      primary: 'upstream', fallback: null, pinned: true,
    });
    await expect(routeFrom({ source: 'both', fallback: null }, surface('emulated', null))).rejects.toMatchObject({
      status: 503, code: 'backend_unavailable',
    });
  });
});

describe('resolveRequestRoute', () => {
  const routing = (source: ApiSource, fallback: ApiFallback): SurfaceRouting => ({
    backendFor: async () => 'codex',
    sourceFor: vi.fn(async () => source),
    fallbackFor: vi.fn(async () => fallback),
  });

  it('reads either key namespace and resolves once per request', async () => {
    const req = { claudeApiKey: { id: 9, name: 'k', keyPrefix: 'sk-ant-', adminUserId: null, source: 'upstream', fallback: 'emulated' } } as unknown as FastifyRequest;
    expect(gatewayKeyPins(req)).toEqual({ id: 9, backendEngine: null, source: 'upstream', fallback: 'emulated' });
    const r = routing('emulated', null);
    expect(await resolveRequestRoute(req, r, 'anthropic')).toEqual({ primary: 'upstream', fallback: 'emulated', pinned: true });
    expect(await resolveRequestRoute(req, r, 'anthropic')).toBe(req.gatewayRoute);

    const unauthenticated = {} as FastifyRequest;
    expect(gatewayKeyPins(unauthenticated)).toBeNull();
    const surfaceRouting = routing('upstream', 'emulated');
    expect(await resolveRequestRoute(unauthenticated, surfaceRouting, 'openai')).toEqual({ primary: 'upstream', fallback: 'emulated', pinned: false });
    await resolveRequestRoute(unauthenticated, surfaceRouting, 'openai');
    expect(surfaceRouting.sourceFor).toHaveBeenCalledTimes(1);
  });

  it.each(API_SURFACE_IDS)('defaults to emulated without a fallback when the routing has no source (%s)', async (surfaceId) => {
    expect(await resolveRequestRoute({} as FastifyRequest, { backendFor: async () => 'codex' }, surfaceId)).toEqual({
      primary: 'emulated', fallback: null, pinned: false,
    });
  });
});

describe('fallbackReason', () => {
  it('names a not-sent forward and nothing else', () => {
    const notSent = new UpstreamNotSentError('upstream_refused', 'refused', { status: 503, code: 'upstream_refused' });
    expect(fallbackReason(notSent)).toBe('upstream_refused');
    expect(notSent).toBeInstanceOf(ApiError);
    // The reason never reaches the rendered body.
    expect(notSent.toJSON()).toEqual({ message: 'refused', code: 'upstream_refused', type: 'api_error' });
    expect(fallbackReason(new ApiError('timeout', { status: 504, code: 'upstream_timeout' }))).toBeNull();
    expect(fallbackReason(new Error('x'))).toBeNull();
  });
});
