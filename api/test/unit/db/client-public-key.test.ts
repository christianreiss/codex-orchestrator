import { describe, expect, it } from 'vitest';
import { allowPublicKeyRetrieval } from '../../../src/db/client.js';

describe('allowPublicKeyRetrieval', () => {
  it('allows the bundled mysql service when unset or empty', () => {
    expect(allowPublicKeyRetrieval({ DB_HOST: 'mysql', DB_ALLOW_PUBLIC_KEY_RETRIEVAL: undefined })).toBe(true);
    expect(allowPublicKeyRetrieval({ DB_HOST: 'mysql', DB_ALLOW_PUBLIC_KEY_RETRIEVAL: '  ' })).toBe(true);
  });

  it('refuses any other host when unset', () => {
    expect(allowPublicKeyRetrieval({ DB_HOST: 'db.example.org', DB_ALLOW_PUBLIC_KEY_RETRIEVAL: undefined })).toBe(false);
    expect(allowPublicKeyRetrieval({ DB_HOST: '127.0.0.1', DB_ALLOW_PUBLIC_KEY_RETRIEVAL: '' })).toBe(false);
  });

  it('honours an explicit setting either way', () => {
    expect(allowPublicKeyRetrieval({ DB_HOST: 'db.example.org', DB_ALLOW_PUBLIC_KEY_RETRIEVAL: 'true' })).toBe(true);
    expect(allowPublicKeyRetrieval({ DB_HOST: 'db.example.org', DB_ALLOW_PUBLIC_KEY_RETRIEVAL: 'ON' })).toBe(true);
    expect(allowPublicKeyRetrieval({ DB_HOST: 'mysql', DB_ALLOW_PUBLIC_KEY_RETRIEVAL: 'false' })).toBe(false);
    expect(allowPublicKeyRetrieval({ DB_HOST: 'mysql', DB_ALLOW_PUBLIC_KEY_RETRIEVAL: '0' })).toBe(false);
  });
});
