/**
 * Writes frontend/e2e/chatty-preview-examples.json from the server's own
 * `present()`, so the panel's Playwright fixtures use the exact preview shape
 * the API seals and emits. A unit test (test/unit/chatty/preview-examples.test.ts)
 * fails when the committed file drifts from this output.
 *
 *   npm run chatty:examples
 */
import { writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { administrationTools } from '../src/services/chatty/tools.js';
import { present } from '../src/services/chatty/presentation.js';

const HOST = { id: 8, fqdn: 'web01.example.org', engines: 'codex,claude', secure: 1, vip: 0 };
const CASES: Record<string, { tool: string; arguments: Record<string, unknown>; before: unknown }> = {
  host_engines_remove: { tool: 'host_engines', arguments: { id: 8, engines: ['claude'] }, before: HOST },
  host_vip_on: { tool: 'host_vip', arguments: { id: 8, enabled: true }, before: HOST },
};

export function chattyPreviewExamples() {
  const tools = administrationTools();
  return Object.fromEntries(Object.entries(CASES).map(([key, c]) => {
    const tool = tools.find((t) => t.name === c.tool);
    if (!tool) throw new Error(`unknown Chatty tool ${c.tool}`);
    const shown = present(tool, c.arguments, c.before);
    return [key, { tool: c.tool, arguments: c.arguments, before: shown.before, preview: shown.preview, done: shown.done }];
  }));
}

export const EXAMPLES_PATH = resolve(dirname(fileURLToPath(import.meta.url)), '../../frontend/e2e/chatty-preview-examples.json');

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  writeFileSync(EXAMPLES_PATH, `${JSON.stringify(chattyPreviewExamples(), null, 2)}\n`);
  process.stdout.write(`wrote ${EXAMPLES_PATH}\n`);
}
