import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_CHATGPT_USAGE_CRON_INTERVAL_SECONDS,
  resolveChatGptUsageWorkerIntervalSeconds,
} from '../../../src/ops/chatgpt-usage-worker.js';
import { chatGptUsageObligations } from '../../../src/ops/provider-obligations.js';
import { memoryOwner } from '../../helpers/memory-owner.js';

const open: Array<() => void> = [];
afterEach(() => open.splice(0).forEach((close) => close()));

describe('chatgpt usage worker', () => {
  it('defaults to a 15-minute cadence, safely below the wrapper stale threshold', () => {
    expect(resolveChatGptUsageWorkerIntervalSeconds(undefined)).toBe(
      DEFAULT_CHATGPT_USAGE_CRON_INTERVAL_SECONDS,
    );
    expect(DEFAULT_CHATGPT_USAGE_CRON_INTERVAL_SECONDS).toBe(15 * 60);
  });

  it('polls nothing while Codex is switched off fleet-wide', () => {
    const due = (versions: Record<string, unknown>[]) => {
      const { state, close } = memoryOwner({
        versions,
        providerAccounts: [{ id: 1, engine: 'codex', state: 'enabled', mergedIntoAccountId: null }],
      });
      open.push(close);
      return chatGptUsageObligations(state.snapshot(), 900_000).map((work) => work.key);
    };
    expect(due([])).toEqual(['1']);
    expect(due([{ name: 'codex_engine_disabled', version: '1' }])).toEqual([]);
  });
});
