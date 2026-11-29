import type { FastifyInstance, FastifyRequest } from 'fastify';

/** `GET /companion/v1/accounts`: authorised before and after the read, like `/companion/v1/quotas`. */
export function registerCompanionAccounts(
  app: FastifyInstance,
  deps: {
    authorize(req: FastifyRequest): Promise<unknown>;
    read(): Promise<unknown>;
  },
) {
  app.get('/companion/v1/accounts', async (req) => {
    await deps.authorize(req);
    const result = await deps.read();
    await deps.authorize(req);
    return result;
  });
}
