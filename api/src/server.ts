import { startQuotaWorker } from './ops/quota-worker.js';
import { startAccountPolicyWorker } from './ops/account-policy-worker.js';
import { startQuotaPaceWorker } from './ops/quota-pace-worker.js';
import { startFeedbackWorker } from './ops/feedback-worker.js';
import { startBoardWorker } from './ops/board-worker.js';
import Fastify, { LogController, type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import multipart from '@fastify/multipart';
import { loadEnv } from './env.js';
import { loggerOptions } from './util/log.js';
import { createDb } from './db/client.js';
import { createOwnedControlPlane } from './control-plane/bootstrap.js';
import { acquireStorageOwnership } from './control-plane/storage-owner.js';
import { composeOwnerServices } from './ops/owner-composition.js';
import { startChatGptUsageWorker } from './ops/chatgpt-usage-worker.js';
import { Keyring } from './security/keyring.js';
import { recordBootObservations, runBootChecks } from './ops/boot-checks.js';
import { ensureAdvisorHost } from './ops/ensure-advisor-host.js';
import { ensureExternalHost } from './ops/ensure-external-host.js';
import { loadExternalRoomIndex } from './services/external-clients/room-index.js';
import { ensureAgentPolicy } from './ops/ensure-agent-policy.js';
import { startAuthVerificationWorker } from './ops/auth-verification-worker.js';
import { startAuthRetentionWorker } from './ops/auth-retention-worker.js';
import { startMattPocockSkillsWorker } from './ops/mattpocock-skills-worker.js';
import { startSchedulesWorker } from './ops/schedules-worker.js';
import { startAgentPortalWorker } from './ops/agent-portal-worker.js';
import { startInsecureFleetWindowWorker } from './ops/insecure-fleet-window-worker.js';
import { startWrapperRolloutWorker } from './ops/wrapper-rollout-worker.js';
import { startAgentTransfersWorker } from './ops/agent-transfers-worker.js';
import { startSlopJobsWorker } from './services/slop-jobs.js';
import { startAgentMessagingWorker } from './ops/agent-messaging-worker.js';
import { startGrokUsageWorker } from './ops/grok-usage-worker.js';
import { startKimiUsageWorker } from './ops/kimi-usage-worker.js';
import { startClaudeUsageReadWorker } from './ops/claude-usage-read-worker.js';
import { startProviderCreditProbeWorker } from './ops/provider-credit-probe-worker.js';
import { attachShutdown } from './ops/shutdown.js';
import { initTracing, shutdownTracing } from './observability/tracing.js';
import { BootTimer } from './ops/boot-timing.js';
import { startTrafficCensus } from './observability/traffic-census.js';
import { makeTrafficCensusPlugin } from './http/plugins/traffic-census.js';

import { envelopePlugin } from './http/plugins/envelope.js';
import { generateRequestId, requestIdPlugin } from './http/plugins/request-id.js';
import { makeClientIpPlugin } from './http/plugins/client-ip.js';
import { trustProxyOption } from './http/proxy-trust.js';
import { makeAuthHostPlugin } from './http/plugins/auth-host.js';
import { makeAuthAdminPlugin } from './http/plugins/auth-admin.js';
import { makeCapabilitiesPlugin } from './http/plugins/capabilities.js';
import { corsPlugin } from './http/plugins/cors.js';

import { registerAllRoutes } from './routes/index.js';
import { refreshAccountUsageNow, setNewAccountUsageReader } from './services/account-usage-refresh.js';
import { registerWsServer } from './ws/server.js';

/** `timer` receives each start phase; the process entry point logs it once listening. */
export async function buildServer(timer = new BootTimer()) {
  const env = loadEnv();
  // No-op unless OTEL_TRACES_ENABLED is set — with it unset no OpenTelemetry
  // package is even imported. Before anything worth tracing runs.
  await initTracing(env);
  timer.lap('process load');
  // Typed owner metadata replaces the legacy query cache and its resync timer.
  const { db, pool } = createDb(env);
  const keyring = Keyring.fromEnv(env);
  // Database lock loss fences state, but does not cancel an already issued file
  // operation. Keep the shared-store lock until all effects drain or we exit.
  const storageOwner = await acquireStorageOwnership(env.DATA_ROOT ?? '/app/storage')
    .catch(async error => { await pool.end(); await shutdownTracing(); throw error; });
  timer.lap('storage lock');
  const ownerLogger: { app?: FastifyInstance } = {};
  const plane = await createOwnedControlPlane({
    pool, handle: db, env, keyring, timer,
    error: err => ownerLogger.app ? ownerLogger.app.log.error({ err }, 'control-plane owner failure') : console.error('[boot] control-plane failure', err),
    prepare: async held => {
      const db = held as unknown as import('./db/client.js').Database;

  // This callback runs after migrations, under exclusive ownership and before
  // hydration. No owner is bound yet: only plain SQL belongs here.
  await runBootChecks(env, db);
  // The Fleet Advisor's server-owned host. A failure only disables the
  // advisor, never the API.
  await ensureAdvisorHost(db, env, keyring)
    .then((outcome) => {
      if (outcome.status !== 'present') console.warn(`[boot] advisor host ${outcome.status} (#${outcome.host_id})`);
      if (outcome.bootstrap === 'unwritable')
        console.warn('[boot] cannot write DATA_ROOT/advisor/bootstrap.json; deploy.sh creates store/advisor owned by uid 10001');
    })
    .catch((err) => {
      console.warn(`[boot] could not ensure the advisor host: ${String(err)}`);
    });
  // The server-owned host of external clients (docs/external-clients.md). A
  // failure only disables external clients, never the API.
  await ensureExternalHost(db)
    .then((outcome) => {
      if (outcome.status !== 'present') console.warn(`[boot] external host ${outcome.status} (#${outcome.host_id})`);
    })
    .catch((err) => {
      console.warn(`[boot] could not ensure the external host: ${String(err)}`);
    });
  // Project-room seats of external clients; empty on failure (fails closed: no seats).
  await loadExternalRoomIndex(db).catch((err) => {
    console.warn(`[boot] could not load external client room seats: ${String(err)}`);
  });

    },
  }).catch(async error => { await pool.end(); await shutdownTracing(); await storageOwner.close(); throw error; });
  const app: FastifyInstance = Fastify({
    logger: loggerOptions(env),
    trustProxy: trustProxyOption(env),
    logController: new LogController({ disableRequestLogging: true }),
    bodyLimit: 32 * 1024 * 1024,
    routerOptions: { ignoreTrailingSlash: true, caseSensitive: true },
    genReqId: generateRequestId,
  });

  // Registered first: Fastify closes hooks in reverse order, so workers and
  // external effects drain before the owner releases its lock.
  app.addHook('onClose', async () => { await plane.close(); await pool.end(); await shutdownTracing(); await storageOwner.close(); });
  app.addHook('onRequest', async () => { plane.runtime.assertOwner(); });
  ownerLogger.app = app;
  app.decorate('controlPlane', plane);
  try {
  const policyVersion = await ensureAgentPolicy(db);
  if (policyVersion !== null) app.log.warn({ version_id: policyVersion }, 'stored the default agent policy');
  timer.lap('agent policy');
  // Waits for the runner's health answer, up to its timeout.
  await recordBootObservations(env, db);
  timer.lap('runner health and wrapper release');
  await composeOwnerServices(app, { db, env, keyring }, plane);
  timer.lap('owner services');
  // Decorate shared infrastructure so route modules can find it.
  app.decorate('db', db);
  app.decorate('env', env);
  app.decorate('keyring', keyring);

  // Plugins (order matters: the traffic census scope first, then cookies +
  // cors + request-id + client-ip; envelope last so it can
  // catch errors thrown by any of the above)
  await app.register(makeTrafficCensusPlugin());
  await app.register(cookie, { hook: 'onRequest' });
  await app.register(corsPlugin);
  await app.register(multipart, { limits: { fileSize: 16 * 1024 * 1024 } });
  await app.register(requestIdPlugin);
  await app.register(makeClientIpPlugin(env));
  await app.register(makeAuthHostPlugin(db, env));
  await app.register(makeAuthAdminPlugin(db, env));
  // Must precede route registration: its onRoute hook only sees routes added
  // after it, and a route it never saw is a route it never gated.
  await app.register(makeCapabilitiesPlugin());
  await app.register(envelopePlugin);
  timer.lap('plugins');

  await registerAllRoutes(app, { db, env, keyring });
  setNewAccountUsageReader((engine, accountId) => refreshAccountUsageNow({ db, env, keyring }, engine, accountId));
  await registerWsServer(app, env, db);
  timer.lap('routes');
  startAuthVerificationWorker(app, env, db, keyring);
  startAuthRetentionWorker(app, db);
  startMattPocockSkillsWorker(app, db);
  startAgentPortalWorker(app, db, env, keyring);
  startSchedulesWorker(app, db, keyring);
  startQuotaWorker(app, db, env, keyring);
  startAccountPolicyWorker(app, env, db, keyring);
  startQuotaPaceWorker(app, db, keyring);
  startAgentMessagingWorker(app, db, env, keyring);
  startInsecureFleetWindowWorker(app, db, env);
  startWrapperRolloutWorker(app, db, env);
  startAgentTransfersWorker(app, db, env);
  startSlopJobsWorker(app, { db, env, keyring });
  startGrokUsageWorker(app, db, env, keyring);
  startKimiUsageWorker(app, db, env, keyring);
  startChatGptUsageWorker(app, db, env);
  startClaudeUsageReadWorker(app, db);
  startProviderCreditProbeWorker(app, db, env, keyring);
  startFeedbackWorker(app, { db, env, keyring });
  startBoardWorker(app, db, env, keyring);
  timer.lap('workers');
  const stopCensus = startTrafficCensus(app.log, env.TRAFFIC_CENSUS_INTERVAL_SECONDS);
  app.addHook('onClose', async () => { stopCensus(); });

  } catch (error) { await app.close(); throw error; }

  attachShutdown(app);
  return app;
}

declare module 'fastify' {
  interface FastifyInstance {
    db: ReturnType<typeof createDb>['db'];
    env: ReturnType<typeof loadEnv>;
    keyring: Keyring;
    controlPlane: Awaited<ReturnType<typeof createOwnedControlPlane>>;
  }
}

const isMain = import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  const env = loadEnv();
  let app: Awaited<ReturnType<typeof buildServer>>;
  const timer = new BootTimer();
  try {
    app = await buildServer(timer);
  } catch (err) {
    // Node prints the offending source line with the stack; for `dist/server.js`
    // that is a screenful of minified bundle around the real reason. Boot
    // failures (a migration that will not apply, most likely) get one line.
    process.stderr.write(`[boot] fatal: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }
  // A lost owner lock is final for this process: every request would fail
  // assertOwner while the container still looks alive, and nothing reacquires.
  // Exit so the container restart policy brings up a fresh owner that hydrates.
  app.controlPlane.ownership.onLost((reason) => {
    app.log.fatal({ err: reason }, 'control-plane ownership lost; exiting for restart');
    setTimeout(() => process.exit(1), 250).unref();
  });
  try {
    app.controlPlane.runtime.assertOwner();
    await app.listen({ host: env.LISTEN_HOST, port: env.LISTEN_PORT });
    timer.lap('listen');
    // One line per start: where the time until the first request went.
    app.log.info({ boot: timer.summary() }, timer.line());
  } catch (err) {
    app.log.error({ err }, 'failed to start');
    process.exit(1);
  }
}
