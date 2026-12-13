import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { INSTALLER_ASSET_DIR, installerBody, launcherBody } from '../../../src/services/wrapper-installer-assets.js';

describe('wrapper installer assets', () => {
  it('resolves every marker, with and without the IP binding notice', () => {
    for (const body of [installerBody(true), installerBody(false), launcherBody()]) expect(body).not.toMatch(/^#@[a-z_]+@$/m);
    expect(installerBody(true).match(/^\s*ip_binding_notice\b/gm)).toHaveLength(4);
    expect(installerBody(false)).not.toContain('ip_binding_notice');
  });

  it('is copied into the image by the build, by directory listing', () => {
    const build = readFileSync(resolve(import.meta.dirname, '../../../scripts/build.ts'), 'utf8');
    expect(build).toContain("resolve(root, 'src/services/wrapper-installer')");
    expect(build).toContain("resolve(dist, 'wrapper-installer')");
    expect(readdirSync(INSTALLER_ASSET_DIR).every((file) => file.endsWith('.sh'))).toBe(true);
  });
});
