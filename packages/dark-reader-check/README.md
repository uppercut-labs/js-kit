# @uppercut-labs/dark-reader-check

Opens your site in Chromium with the real Dark Reader extension switched on, and says whether Dark Reader changed the page, was locked out by it, or did nothing.

It downloads one pinned release, checks its checksum, and first proves on a plain white page that the extension works. Without that proof, a site that locks Dark Reader out would pass with an extension that never ran.

## Install

```sh
npm install --save-dev @uppercut-labs/dark-reader-check playwright-core
npx playwright-core install chromium
```

You need Playwright's own Chromium or another full Chromium. Google Chrome and Edge no longer load an extension from a folder, and Playwright's headless shell has no extensions.

## Use

```ts
import { chromium } from "playwright-core";
import { openDarkReader } from "@uppercut-labs/dark-reader-check";

const darkReader = await openDarkReader({ chromium });
try {
  const page = await darkReader.context.newPage();
  await page.goto("http://127.0.0.1:4173/");
  console.log(await darkReader.outcome(page));
  // Now run your own checks on the page as a Dark Reader user sees it.
} finally {
  await darkReader.close();
}
```

An ordinary page prints the first line, and one with `<meta name="darkreader-lock">` the second:

```text
{ kind: 'transformed', colors: { text: 'rgb(211, 207, 201)', background: 'rgb(27, 29, 30)' } }
{ kind: 'locked', colors: { text: 'rgb(34, 34, 34)', background: 'rgb(250, 250, 250)' } }
```

To check that the changed page can still be read, hand it to `@uppercut-labs/page-gates` with one theme: `checkPage(page, { themes: [{ name: "Dark Reader" }] })`.

## openDarkReader(options)

| Option | Default | Meaning |
| --- | --- | --- |
| `chromium` | required | `chromium` from `playwright-core`, `playwright` or `@playwright/test` |
| `release` | 4.9.133 | `{ version, sha256 }`: another release, with the checksum of its `darkreader-chrome-mv3.zip` |
| `extensionDir` | none | An unpacked Dark Reader to use as it is, in place of a release |
| `cacheDir` | `dark-reader-check` in the system's temporary folder | Where the archive is kept between runs. Its checksum is checked every time |
| `launch` | none | Passed on to Playwright: `executablePath`, `viewport`, `ignoreHTTPSErrors` and the rest |
| `timeoutMs` | `15000` | How long the extension may take to start and to change a page |

| It returns | What it is |
| --- | --- |
| `context` | The browser context with the extension on. Open your pages here |
| `outcome(page)` | `{ kind, colors }`, where `kind` is `transformed`, `locked` or `untouched`. Waits until it is clear |
| `setEnabled(isEnabled)` | Switches Dark Reader on or off for every site. Open pages follow, so you can compare one page both ways |
| `version` | The version that is loaded |
| `close()` | Closes the browser and removes its profile |

It throws a `DarkReaderError` when the archive cannot be fetched or has another checksum, when the folder does not hold Dark Reader, when the extension never starts, and when it does not change the control page.

## Rules it keeps

- Dark Reader's own detection of dark sites and its clock are switched off, so the result does not depend on the hour or the site.
- `untouched` with the extension on is a finding: Dark Reader could not reach the page.
- The archive is unpacked in Node, so it runs the same on macOS, Windows and Linux. Each run has its own browser profile, removed at the end.
- The extension's help page and news request are blocked. No test traffic goes to its site.

## Limits

- The first run needs the network. Behind a proxy, Node 22 reads `HTTPS_PROXY` only with `NODE_USE_ENV_PROXY=1`.
- Chromium only. Dark Reader for Firefox and Safari can draw a page differently.

## Tests

```sh
npm install && npx playwright-core install chromium && npm test
```

The tests load the real extension in a real browser: the full Chromium named by `QA_BROWSER`, else Playwright's own. They fail when there is none.

## License

MIT
