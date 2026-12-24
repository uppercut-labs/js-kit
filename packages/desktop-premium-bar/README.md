# @uppercut-labs/desktop-premium-bar

A premium bar for desktop Electron apps. [`@uppercut-labs/electron-qa-measurements`](https://github.com/uppercut-labs/js-kit/tree/main/packages/electron-qa-measurements) reports timings and does not say what is good enough. This package judges those results against fixed thresholds (typing latency, command-palette open time, focus and crash recovery) and gives one pass or fail verdict, as a function and as the `premium-gate` command. It also ships the shared packaging templates for Linux, macOS and Windows, and re-exports the installed-app check from [`@uppercut-labs/desktop-installed-check`](https://github.com/uppercut-labs/js-kit/tree/main/packages/desktop-installed-check).

It is meant to be used next to `@uppercut-labs/electron-command-menu`, `@uppercut-labs/electron-child-process-runner`, `@uppercut-labs/electron-bridge-test-double` and the PyPI package `uppercut-presentmon-measure` for Windows frame-time capture. Only the measurement package and the installed check are dependencies.

## Install

```sh
npm install @uppercut-labs/desktop-premium-bar
```

Requires Node 18 or newer.

## The premium-bar gate

```ts
import { measureCommandPalette, measureTyping, generateText } from '@uppercut-labs/electron-qa-measurements';
import { judgePremiumBar, formatGateResult } from '@uppercut-labs/desktop-premium-bar';

const typing = await measureTyping(win, { field: '#search', text: generateText(220) });
const palette = await measureCommandPalette(win, { openSelector: '.palette' });

const result = judgePremiumBar({
  typing: { emptyDraft: typing },
  palette,
  windowFocusedAfterTyping: win.isFocused(),
});
console.log(formatGateResult(result));
if (!result.passed) process.exitCode = 1;
```

`result.passed` is true only when every check passes. `result.checks` has one entry per measurement, and `result.reasons` lists every failure as `<check>: <reason>`.

| Check | Passes when |
| --- | --- |
| `typing <name>` | at least 200 samples, p95 at most 50 ms, max at most 100 ms |
| `palette` | it opened at least once and the slowest open was at most 50 ms |
| `window never focused` | `windowFocusedAfterTyping` is `false` (judged only when given) |
| `entry opened by typing` | `entryOpened` is `true` (judged only when given) |
| `typing survives a kill` | `recovery.typedSurvived` is `true` (judged only when given) |

At least one typing run and a palette measurement are required. A missing one is a failure, not a pass.

| Export | Meaning |
| --- | --- |
| `PREMIUM_BAR` | The frozen thresholds: `typingMinSamples` 200, `typingP95Ms` 50, `typingMaxMs` 100, `paletteMaxMs` 50 |
| `judgePremiumBar(input, thresholds?)` | The whole gate. `thresholds` overrides individual limits |
| `judgeTyping(name, measurement, thresholds?)`, `judgePalette(measurement, thresholds?)` | One check. Each takes either a full result from the measurement package or just its `latency` or `open` statistics |
| `fromLegacyReport(report)` | Converts the older flat report shape (`emptyDraft`, `longDraft`, `typedEntry`, `paletteOpen`, `entryOpened`, `windowFocusedAfterTyping`) into gate input |
| `formatGateResult(result)` | One line per check and a verdict line |

The command line does the same for a saved report:

```sh
npx premium-gate qa-report.json
```

The file is either gate input (`{ "typing": { ... }, "palette": { ... } }`) or the older flat report shape. Exit status 0 passes, 1 fails, 2 is a usage or file error.

## Installed-app check

The script that checks an installed app on macOS and Linux is [`@uppercut-labs/desktop-installed-check`](https://github.com/uppercut-labs/js-kit/tree/main/packages/desktop-installed-check) (POSIX `sh` on macOS and Linux, plus a Node wrapper). This package depends on it and re-exports its functions (`runInstalledCheck`, `parseInstalledCheckOutput`, `installedCheckEnvironment`, `installedCheckScript`, `INSTALLED_CHECK_STEPS`). Its README has the steps, the variables and the API.

To run the script by path:

```sh
PACKAGE_ENV=out/package.env EVIDENCE=qa/evidence DATA_DIR=/tmp/app-data sh node_modules/@uppercut-labs/desktop-installed-check/scripts/installed-check.sh list
```

The Linux container check mounts that package's `scripts` folder at `/kit` (see `scripts/linux/container-check.sh`). The memory step's budget and ceiling defaults (300 MB and 680 MB) are the same as `@uppercut-labs/electron-private-memory`.

There is no Windows version; Windows apps have `installed-check.ps1` in their own project.

## Packaging files

The packaging and install templates a desktop Electron app needs are in `scripts/`:

| File | Used by |
| --- | --- |
| `scripts/install.cmd` | the Windows install, started through Explorer |
| `scripts/linux/app.desktop.in`, `deb-control.in`, `deb-postinst.in`, `deb-postrm.in`, `portable-install.sh.in`, `apparmor-profile.in` | the Linux `.deb` and portable tarball (the app's own `make-packages.sh`) |
| `scripts/linux/container-check.sh` | the installed check of a Linux package in a clean container; it finds `@uppercut-labs/desktop-installed-check`'s `installed-check.sh` mounted at `/kit` |
| `scripts/mac/entitlements.app.plist`, `entitlements.app.adhoc.plist`, `entitlements.helper.plist` | macOS signing with the hardened runtime (the ad-hoc set keeps library validation off, which an ad-hoc signed Electron app needs to start) |

Point the app's packaging at `node_modules/@uppercut-labs/desktop-premium-bar/scripts/` instead of keeping its own copies. The `.in` files are templates: the app's packaging script fills in `@PRODUCT_NAME@`, `@APP_ID@`, `@LINUX_NAME@`, `@VERSION@` and the other `@NAME@` placeholders. `install.cmd` starts an `install.ps1` that the app supplies next to it, with the system PowerShell named by its full path, so a `powershell` file in the folder it runs from is never started (since 1.0.1).

## Tests

From the repository root, after `npm install` and `npm run build`: `npx vitest run packages/desktop-premium-bar`. The tests cover the gate (limits on both sides, missing data, thresholds, the legacy report), the command line, the packaging files and the re-exports. The installed-check script and its output parser are tested in `@uppercut-labs/desktop-installed-check`.

## License

MIT
