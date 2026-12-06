import { describe, expect, it } from 'vitest';
import { runnerFetchFailure } from '../../../../src/services/adapters/runner-cancellation.js';

describe('runnerFetchFailure', () => {
  it('names the network cause and the elapsed time, not only "fetch failed"', () => {
    const err = new TypeError('fetch failed', { cause: Object.assign(new Error('Headers Timeout Error'), { code: 'UND_ERR_HEADERS_TIMEOUT' }) });
    expect(runnerFetchFailure(err, performance.now() - 300_000)).toMatch(/^fetch failed \(UND_ERR_HEADERS_TIMEOUT\) after 300\d{3} ms$/);
    expect(runnerFetchFailure(new Error('socket hang up'), performance.now())).toMatch(/^socket hang up after \d+ ms$/);
  });
});
