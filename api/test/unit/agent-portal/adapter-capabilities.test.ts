import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { launchCapabilities } from '../../../src/control-plane/state/session-update.js';

const root = resolve(import.meta.dirname, '../../../..');
const sent = JSON.parse(
  readFileSync(join(root, 'wrappers/cxx/internal/agentportal/capabilities.json'), 'utf8'),
) as Record<'session' | 'launch' | 'relay', Record<string, unknown>>;

/** Every protocol capability the server reads, as `.name` in code or `$.name` in SQL. */
function readByServer(): string[] {
  const names = new Set<string>();
  const src = join(root, 'api/src');
  for (const file of readdirSync(src, { recursive: true, encoding: 'utf8' })) {
    if (!file.endsWith('.ts')) continue;
    const text = readFileSync(join(src, file), 'utf8');
    for (const [, name] of text.matchAll(
      /\.([a-z_]+_(?:(?:protocol|contract|chat|recovery|identity|notice)_version|state_protocol))\b/g,
    ))
      names.add(name!);
  }
  return [...names].sort();
}

describe('adapter capabilities shared with the wrapper', () => {
  it('reads exactly the protocol capabilities a wrapper sends', () => {
    expect(Object.keys({ ...sent.session, ...sent.launch }).sort()).toEqual(readByServer());
  });

  it('keeps every protocol of the launch across a later bind', () => {
    const launch: Record<string, unknown> = { ...sent.session, ...sent.launch, supervisor_model: 'opus' };
    const bound = { ...sent.session, listen: true, ...launchCapabilities(launch) };
    // control_state_protocol is negotiated at registration and not read later.
    const { control_state_protocol: _negotiated, ...kept } = launch;
    expect(bound).toEqual({ ...kept, listen: true });
  });
});
