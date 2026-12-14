import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * `owner_admin_event_id` is derived owner RAM: `/admin/ws/info`, Git Director
 * and server retention read it as the latest `admin_events` id. Only
 * `insertOwnedAdminEvent` (and `adminAudit`, which calls it) advances it, so an
 * owner mutation that inserts the row itself leaves the head behind until the
 * next boot hydration (2026-11-20: daemon operations, feedback configuration
 * and purge, and admin toasts did). Nothing else may insert the row.
 */
const OWNED_HELPER = {
  'src/control-plane/state/admin.ts': 1,
  // Offline tool: it holds the owner lock while the API is stopped, so there is no
  // running head to leave behind; the next boot hydrates it from the log (D-1).
  'src/ops/reset-owner-password.ts': 1,
};

const root = fileURLToPath(new URL('../../../', import.meta.url));

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return path.endsWith('.ts') ? [path] : [];
  });
}

describe('owner admin-event head', () => {
  it('has no admin_events insert outside the owned helper', () => {
    const found: Record<string, number> = {};
    for (const file of sources(join(root, 'src'))) {
      const count = (readFileSync(file, 'utf8').match(/\.insert\(\s*(?:schema\.)?adminEvents\s*\)/g) ?? []).length;
      if (count) found[relative(root, file)] = count;
    }
    expect(found).toEqual(OWNED_HELPER);
  });
});
