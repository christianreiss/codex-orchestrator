import dns from 'node:dns';
import { syncBuiltinESMExports } from 'node:module';
import { isIP } from 'node:net';

/**
 * Keeps the suite off the network. A service that looks up the newest vendor
 * CLI or an account profile otherwise asks the real provider from a test, and
 * the test then passes, crawls or times out with that server. Names that are
 * not local fail at once, as on an offline host; tests that need an answer stub
 * it or start a server on 127.0.0.1.
 */
const local = new Set([
  process.env.DB_HOST,
  process.env.TEST_DATABASE_URL && new URL(process.env.TEST_DATABASE_URL).hostname,
]);
const lookup = dns.lookup as (...args: unknown[]) => void;

dns.lookup = ((host: string, ...rest: unknown[]) => {
  if (isIP(host) || /(?:^|\.)localhost$/.test(host) || local.has(host)) return lookup(host, ...rest);
  const callback = rest.at(-1) as (error: Error) => void;
  const error = Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), {
    code: 'ENOTFOUND', errno: -3008, syscall: 'getaddrinfo', hostname: host,
  });
  process.nextTick(callback, error);
}) as typeof dns.lookup;
syncBuiltinESMExports();
