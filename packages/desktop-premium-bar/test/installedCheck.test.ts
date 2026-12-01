import { describe, expect, it } from 'vitest';
import * as publicCheck from '@uppercut-labs/desktop-installed-check';
import * as internal from '../src/index.js';

// The script and its behavior are tested in @uppercut-labs/desktop-installed-check. These tests only
// prove that this package still hands out the same functions, so an import from here keeps working.
describe('installed check re-exports', () => {
  it('are the functions of the public package', () => {
    expect(internal.runInstalledCheck).toBe(publicCheck.runInstalledCheck);
    expect(internal.parseInstalledCheckOutput).toBe(publicCheck.parseInstalledCheckOutput);
    expect(internal.installedCheckEnvironment).toBe(publicCheck.installedCheckEnvironment);
    expect(internal.installedCheckScript).toBe(publicCheck.installedCheckScript);
    expect(internal.INSTALLED_CHECK_STEPS).toBe(publicCheck.INSTALLED_CHECK_STEPS);
  });
  it('point at a script that exists', async () => {
    const { existsSync } = await import('node:fs');
    expect(existsSync(internal.installedCheckScript)).toBe(true);
  });
});
