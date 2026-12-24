import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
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
  it.skipIf(process.platform !== 'win32')('install.cmd starts the system PowerShell, not one planted in the folder it runs from', () => {
    const work = mkdtempSync(join(tmpdir(), 'install-cmd-'));
    try {
      const app = join(work, 'app');
      const cwd = join(work, 'cwd');
      mkdirSync(app);
      mkdirSync(cwd);
      copyFileSync(join(scripts, 'install.cmd'), join(app, 'install.cmd'));
      writeFileSync(join(app, 'install.ps1'), "Set-Content -LiteralPath (Join-Path $PSScriptRoot 'installed') -Value ok\r\n");
      writeFileSync(join(cwd, 'powershell.cmd'), '@echo planted> "%~dp0planted"\r\n');
      // With this variable set, cmd skips the current folder, which hides the bug.
      const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toLowerCase() !== 'nodefaultcurrentdirectoryinexepath'));
      spawnSync(process.env.ComSpec ?? 'C:\\Windows\\System32\\cmd.exe', ['/d', '/c', join(app, 'install.cmd')], { cwd, env, windowsHide: true, timeout: 60_000 });
      expect(existsSync(join(cwd, 'planted'))).toBe(false);
      expect(existsSync(join(app, 'installed'))).toBe(true);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }, 60_000);
});
