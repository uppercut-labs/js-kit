import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

describe('packaging files', () => {
  const scripts = fileURLToPath(new URL('../scripts/', import.meta.url));
  const FILES = [
    'install.cmd',
    'linux/app.desktop.in',
    'linux/apparmor-profile.in',
    'linux/container-check.sh',
    'linux/deb-control.in',
    'linux/deb-postinst.in',
    'linux/deb-postrm.in',
    'linux/portable-install.sh.in',
    'mac/entitlements.app.adhoc.plist',
    'mac/entitlements.app.plist',
    'mac/entitlements.helper.plist',
  ];
  it('ship with the package, every one the apps used to copy', () => {
    for (const file of FILES) expect(existsSync(join(scripts, file)), file).toBe(true);
    expect(readdirSync(join(scripts, 'linux')).sort()).toEqual(FILES.filter((f) => f.startsWith('linux/')).map((f) => f.slice(6)).sort());
  });
  it('the ad-hoc entitlements keep library validation off, which an ad-hoc signed Electron app needs to start', () => {
    expect(readFileSync(join(scripts, 'mac', 'entitlements.app.adhoc.plist'), 'utf8')).toContain('com.apple.security.cs.disable-library-validation');
  });
});
