import { describe, expect, it } from 'vitest';
import {
  normalizeSecretScope,
  parseSecretScope,
  scopeCoversEntry,
  secretInScope,
  SECRET_SCOPE_MAX_ENTRIES,
} from '../../../src/services/secret-scope.js';
import { hostSpawnSchema, spawnSecretScope } from '../../../src/services/host-spawn.js';
import { ForbiddenError, ValidationError } from '../../../src/http/errors.js';

describe('secret scope helpers', () => {
  it('reads only NULL/undefined as unrestricted and denies anything malformed', () => {
    expect(parseSecretScope(null)).toBeNull();
    expect(parseSecretScope(undefined)).toBeNull();
    expect(parseSecretScope('null')).toBeNull();
    expect(parseSecretScope([])).toEqual([]);
    expect(parseSecretScope('["tower.*"]')).toEqual(['tower.*']);
    expect(parseSecretScope('{oops')).toEqual([]);
    expect(parseSecretScope(7)).toEqual([]);
    expect(parseSecretScope({ tower: true })).toEqual([]);
    // Bad entries are dropped, never widened into a match-all.
    expect(parseSecretScope(['Tower.*', '*', 3, 'ok'])).toEqual(['ok']);
  });

  it('matches exact slugs and trailing-star prefixes only', () => {
    const scope = ['gh-pat', 'tower.*'];
    expect(secretInScope(null, 'anything')).toBe(true);
    expect(secretInScope([], 'gh-pat')).toBe(false);
    expect(secretInScope(scope, 'gh-pat')).toBe(true);
    expect(secretInScope(scope, 'gh-pat2')).toBe(false);
    expect(secretInScope(scope, 'tower.a')).toBe(true);
    expect(secretInScope(scope, 'tower')).toBe(false);
    expect(secretInScope(scope, 'towerx')).toBe(false);
  });

  it('normalizes operator input and rejects what is not a slug or prefix', () => {
    expect(normalizeSecretScope(null)).toBeNull();
    expect(normalizeSecretScope([' Tower.* ', 'gh-pat', 'gh-pat', ''])).toEqual(['gh-pat', 'tower.*']);
    for (const bad of ['*', 'a*b', '-lead', 'two words', 'x'.repeat(98)])
      expect(() => normalizeSecretScope([bad])).toThrow(ValidationError);
    expect(() => normalizeSecretScope('tower.*')).toThrow(ValidationError);
    expect(() => normalizeSecretScope([1])).toThrow(ValidationError);
    expect(() => normalizeSecretScope(Array.from({ length: SECRET_SCOPE_MAX_ENTRIES + 1 }, (_, i) => `s${i}`))).toThrow(
      ValidationError,
    );
  });

  it('decides whether one scope covers an entry of another', () => {
    expect(scopeCoversEntry(null, 'tower.*')).toBe(true);
    expect(scopeCoversEntry(['tower.*'], 'tower.a')).toBe(true);
    expect(scopeCoversEntry(['tower.*'], 'tower.sub.*')).toBe(true);
    expect(scopeCoversEntry(['tower.*'], 'tower*')).toBe(false);
    expect(scopeCoversEntry(['tower.a'], 'tower.*')).toBe(false);
    expect(scopeCoversEntry(['tower.a'], 'tower.a')).toBe(true);
  });
});

describe('host_spawn_prepare secret scope', () => {
  it('keeps the field optional with no default, so old request hashes are unchanged', () => {
    const base = {
      fqdn: 'new.example',
      engines: ['claude'],
      client_message_id: '9f3f6a3e-1c1b-4b5a-8e44-0c6d3f1a2b3c',
    };
    expect(hostSpawnSchema.parse(base)).not.toHaveProperty('secret_scope');
    expect(hostSpawnSchema.parse({ ...base, secret_scope: ['tower.*'] }).secret_scope).toEqual(['tower.*']);
    expect(hostSpawnSchema.parse({ ...base, secret_scope: null }).secret_scope).toBeNull();
  });

  it('leaves a new host unrestricted only when the source host is unrestricted too', () => {
    expect(spawnSecretScope(undefined, null)).toBeUndefined();
    expect(spawnSecretScope(['Tower.*'], null)).toEqual(['tower.*']);
    expect(spawnSecretScope([], null)).toEqual([]);
    expect(spawnSecretScope(null, null)).toBeNull();
  });

  it('passes a scoped source host its own scope and never anything wider', () => {
    expect(spawnSecretScope(undefined, ['tower.*'])).toEqual(['tower.*']);
    expect(spawnSecretScope(['tower.recherche-token'], ['tower.*'])).toEqual(['tower.recherche-token']);
    expect(spawnSecretScope([], ['tower.*'])).toEqual([]);
    expect(() => spawnSecretScope(null, ['tower.*'])).toThrow(ForbiddenError);
    expect(() => spawnSecretScope(['gh-pat'], ['tower.*'])).toThrow(ForbiddenError);
    expect(() => spawnSecretScope(['tower*'], ['tower.*'])).toThrow(ForbiddenError);
    expect(() => spawnSecretScope(['bad slug'], null)).toThrow(ValidationError);
  });
});
