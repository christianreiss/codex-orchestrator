import fp from 'fastify-plugin';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { clientKind, trafficCensus, type TrafficCensus } from '../../observability/traffic-census.js';

/**
 * Counts every request (direct and `app.inject`) for the traffic census and runs
 * it in its own census scope, so the SQL it issues is billed to its route.
 *
 * Register first: hooks added before this one run outside the scope. Body
 * parsing leaves the async context, so the scope is entered again before
 * validation; everything from there to the handler inherits it.
 */
export function makeTrafficCensusPlugin(census: TrafficCensus = trafficCensus) {
  return fp(
    async function trafficCensusPlugin(app: FastifyInstance) {
      const labels = new WeakMap<FastifyRequest, string>();
      app.addHook('onRequest', (req, _reply, done) => {
        const route = req.routeOptions.url ?? '(unmatched)';
        // A request issued from inside other counted work is a tunnelled or
        // internal one: a communicator frame, a worker probing /healthz.
        const parent = census.currentKind();
        const via = parent === 'ws' ? census.current().split(' ')[1] : parent;
        census.http(req.method, route, clientKind(req, route), via);
        const label = `http ${req.method} ${route}`;
        labels.set(req, label);
        census.run('http', label, done);
      });
      app.addHook('preValidation', (req, _reply, done) => {
        const label = labels.get(req);
        if (label === undefined) done();
        else census.run('http', label, done);
      });
    },
    { name: 'traffic-census' },
  );
}
