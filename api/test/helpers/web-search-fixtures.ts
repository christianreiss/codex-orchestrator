import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * What the runner answered for the recorded Claude CLI 2.1.332 web search
 * runs (`runner/fixtures/websearch/*.exec.json`, regenerated from the
 * `.stream.jsonl` recordings and checked by `runner/test_websearch.py`).
 */
export function runnerWebSearchFixture(name: 'blocked-domains' | 'max-uses'): Record<string, unknown> {
  const path = fileURLToPath(new URL(`../../../runner/fixtures/websearch/claude-2.1.332-web-search-${name}.exec.json`, import.meta.url));
  return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
}
