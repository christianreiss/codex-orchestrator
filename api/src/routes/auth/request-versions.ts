/** Per-request projection of the version snapshot. */
import { type FastifyRequest } from 'fastify';
import { type Host } from '../../db/schema.js';
import { type RouteContext } from '../index.js';
import { publicBaseUrl } from '../../http/proxy-trust.js';
import { type Engine } from '../../util/engine.js';
import { applyHostVersionPolicy, createVersionSnapshotService, type VersionSnapshot } from '../../services/version-snapshot.js';
import { createWrapperBinRegistry } from '../../services/wrapper-bin-registry.js';
import { projectWrapperVersionSnapshot } from '../../services/wrapper-version-projection.js';
import { resolveWrapperPlatform } from '../../util/wrapper-platform.js';

export type RequestVersionProjector = {
  (engine: Engine): Promise<VersionSnapshot>;
  summary(engine: Engine): Promise<VersionSnapshot>;
  invalidate(): void;
};

/** Projects the version snapshot per request: platform, public base URL and the host's version policy. */
export function createRequestVersions(
  ctx: RouteContext,
  versions: ReturnType<typeof createVersionSnapshotService>,
  binaries: ReturnType<typeof createWrapperBinRegistry>,
) {
  const requestVersions = (req: FastifyRequest, host: Host, reuse = false): RequestVersionProjector => {
    const platform = resolveWrapperPlatform(req.headers);
    const baseUrl = publicBaseUrl(req, ctx.env.PUBLIC_BASE_URL);
    const summaries = new Map<Engine, Promise<VersionSnapshot>>();
    const projections = new Map<Engine, Promise<VersionSnapshot>>();
    const invalidate = () => {
      summaries.clear();
      projections.clear();
    };
    const summary = (engine: Engine): Promise<VersionSnapshot> => {
      if (!reuse) return versions.summary(engine);
      let pending = summaries.get(engine);
      if (!pending) {
        pending = versions.summary(engine).catch((error) => {
          invalidate();
          throw error;
        });
        summaries.set(engine, pending);
      }
      return pending;
    };
    const project: RequestVersionProjector = Object.assign(
      (engine: Engine): Promise<VersionSnapshot> => {
        const cached = projections.get(engine);
        if (cached) return cached;
        const pending = (async () =>
          applyHostVersionPolicy(
            await projectWrapperVersionSnapshot({
              snapshot: await summary(engine),
              engine,
              platform,
              publicBaseUrl: baseUrl,
              binaries,
            }),
            host,
            engine,
          ))().catch((error) => {
          invalidate();
          throw error;
        });
        if (reuse) projections.set(engine, pending);
        return pending;
      },
      { summary, invalidate },
    );
    return project;
  };
  return requestVersions;
}
