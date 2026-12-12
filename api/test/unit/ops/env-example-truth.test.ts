import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * `.env.example` becomes the `.env` of every new installation. A name nothing
 * reads is a setting that silently does nothing, and a value that differs from
 * the compose default changes new installations without anyone deciding it.
 */
const ROOT = resolve(import.meta.dirname, '../../../..');
const read = (path: string) => readFileSync(resolve(ROOT, path), 'utf8');

const example = [...read('.env.example').matchAll(/^(?:#\s?)?([A-Z][A-Z0-9_]+)=(.*)$/gm)]
  .map((m) => ({ name: m[1]!, value: m[2]! }));

/** `${NAME:-default}` in the compose file, and the plain `${NAME}`. */
const composeDefaults = new Map(
  [...read('docker-compose.yml').matchAll(/\$\{([A-Z][A-Z0-9_]+)(?::-([^}]*))?\}/g)].map((m) => [m[1]!, m[2] ?? '']),
);

/** The API gets the whole file through `env_file`; env.ts alone is no reader. */
const apiSource = readdirSync(resolve(ROOT, 'api/src'), { recursive: true, encoding: 'utf8' })
  .filter((path) => path.endsWith('.ts') && path !== 'env.ts')
  .map((path) => read(`api/src/${path}`))
  .join('\n');
const apiReads = (name: string) => new RegExp(`\\b(?:env|e)\\.${name}\\b`).test(apiSource);

/** Read by a library from the API's environment. */
const LIBRARY = ['OTEL_EXPORTER_OTLP_ENDPOINT'];
/**
 * Published placeholders the installer replaces, and one open question: the
 * template turns live console updates off, the compose default turns them on.
 */
const DIFFERENT = ['DB_PASSWORD', 'DB_ROOT_PASSWORD', 'ADMIN_WS_ENABLED'];

describe('.env.example', () => {
  it('offers only settings something reads', () => {
    expect(example.length).toBeGreaterThan(60);
    const dead = example.map(({ name }) => name)
      .filter((name) => !composeDefaults.has(name) && !apiReads(name) && !LIBRARY.includes(name));
    expect(dead).toEqual([]);
  });

  it('ships the compose defaults', () => {
    const different = example
      .filter(({ name, value }) => composeDefaults.get(name) && !DIFFERENT.includes(name)
        && value !== composeDefaults.get(name))
      .map(({ name, value }) => `${name}=${value} (compose: ${composeDefaults.get(name)})`);
    expect(different).toEqual([]);
  });

  it('names no setting twice', () => {
    const names = example.map(({ name }) => name);
    expect(names.filter((name, i) => names.indexOf(name) !== i)).toEqual([]);
  });
});
